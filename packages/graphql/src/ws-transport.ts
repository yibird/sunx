import type { GraphQLSchema } from "graphql";
import type { GraphQLContext } from "./context.ts";
import {
  GraphQLConfigurationError,
  formatGraphQLError,
  type FormatErrorOptions,
} from "./errors.ts";
import { isString } from "@sunxjs/core/internal";

export interface BunWebSocketLike {
  send(data: string | Uint8Array): unknown;
  close(code?: number, reason?: string): void;
  readonly data?: { readonly request?: Request; readonly [key: string]: unknown };
}

export interface GraphQLWsHandler {
  readonly protocol: "graphql-transport-ws";
  open(ws: BunWebSocketLike): void;
  message(ws: BunWebSocketLike, message: string | Buffer | Uint8Array): Promise<void>;
  close(ws: BunWebSocketLike, code?: number, reason?: string): Promise<void>;
}

export interface CreateGraphQLWsOptions {
  readonly graphql: typeof import("graphql");
  readonly schema: GraphQLSchema;
  readonly maxBodyBytes: number;
  readonly formatErrorOptions: FormatErrorOptions;
  readonly createContext: (options: {
    readonly req?: Request;
    readonly connectionParams?: Readonly<Record<string, unknown>>;
    readonly signal: AbortSignal;
  }) => Promise<GraphQLContext> | GraphQLContext;
  readonly validateDocument: (query: string) => {
    readonly document?: import("graphql").DocumentNode;
    readonly errors?: readonly import("graphql").GraphQLError[];
  };
  readonly onConnect?: (
    connectionParams: Readonly<Record<string, unknown>> | undefined,
    req: Request | undefined,
  ) => boolean | Record<string, unknown> | Promise<boolean | Record<string, unknown>>;
}

/**
 * 基于可选 peer `graphql-ws` 的传输无关 `makeServer()` 创建 Bun 原生 WebSocket 处理器。
 * - 自动校验 `maxBodyBytes`（超限以 `1009` 关闭连接）；
 * - 每个操作独立创建 `GraphQLContext` 与 `AbortController`；
 * - 连接断开时自动取消该连接上的所有活跃订阅。
 */
export async function createGraphQLWsHandler(
  options: CreateGraphQLWsOptions,
): Promise<GraphQLWsHandler> {
  let makeServer: typeof import("graphql-ws").makeServer;
  try {
    const mod = await import("graphql-ws");
    makeServer = mod.makeServer;
  } catch (cause) {
    throw new GraphQLConfigurationError(
      'Peer dependency "graphql-ws" is required for WebSocket subscriptions. Run `bun add graphql-ws`.',
      { cause },
    );
  }

  const { graphql, schema, maxBodyBytes, formatErrorOptions } = options;
  const server = makeServer({
    schema,
    execute: (args) => graphql.execute(args),
    subscribe: (args) => graphql.subscribe(args),
    onConnect: async (ctx) => {
      if (!options.onConnect) return true;
      const req = (ctx.extra as { request?: Request } | undefined)?.request;
      return options.onConnect(ctx.connectionParams, req);
    },
    context: async (ctx) => {
      const extra = ctx.extra as {
        request?: Request;
        abortController?: AbortController;
      };
      const controller = extra.abortController ?? new AbortController();
      return options.createContext({
        req: extra.request,
        connectionParams: ctx.connectionParams,
        signal: controller.signal,
      });
    },
    onSubscribe: (_ctx, _id, payload) => {
      const validated = options.validateDocument(payload.query);
      if (validated.errors && validated.errors.length > 0) {
        return validated.errors;
      }
      return {
        schema,
        document: validated.document!,
        variableValues: payload.variables,
        operationName: payload.operationName ?? undefined,
      };
    },
    onError: (_ctx, _id, _payload, errors) =>
      errors.map(
        (e) =>
          formatGraphQLError(e, formatErrorOptions) as unknown as import("graphql").GraphQLError,
      ),
  });

  const closedMap = new WeakMap<
    BunWebSocketLike,
    { closed: (code?: number, reason?: string) => Promise<void>; controller: AbortController }
  >();

  return {
    protocol: "graphql-transport-ws",
    open(ws) {
      const controller = new AbortController();
      const closed = server.opened(
        {
          protocol: "graphql-transport-ws",
          send: (data) => {
            ws.send(data);
          },
          close: (code, reason) => {
            ws.close(code, reason);
          },
          onMessage: (cb) => {
            (ws as unknown as { __sunxGqlOnMessage?: typeof cb }).__sunxGqlOnMessage = cb;
          },
        },
        {
          request: ws.data?.request,
          abortController: controller,
        },
      );
      closedMap.set(ws, { closed, controller });
    },
    async message(ws, message) {
      const byteLength = isString(message)
        ? Buffer.byteLength(message, "utf8")
        : message.byteLength;
      if (byteLength > maxBodyBytes) {
        ws.close(1009, "Message too big");
        return;
      }
      const text = isString(message) ? message : new TextDecoder().decode(message);
      const cb = (ws as unknown as { __sunxGqlOnMessage?: (data: string) => Promise<void> })
        .__sunxGqlOnMessage;
      if (cb) {
        await cb(text);
      }
    },
    async close(ws, code, reason) {
      const state = closedMap.get(ws);
      if (!state) return;
      state.controller.abort();
      await state.closed(code, reason);
      closedMap.delete(ws);
    },
  };
}
