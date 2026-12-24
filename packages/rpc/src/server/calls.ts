import type { EventBus, Logger, ModuleRef, ScopeContext } from "@sunxjs/core";
import type { RpcCodec } from "../codec.ts";
import {
  readLimitedBytes,
  type RpcCallContext,
  type RpcInterceptor,
  type RpcObservation,
  type RpcObserver,
  type RpcProcedureMeta,
} from "../contracts.ts";
import {
  normalizeRpcError,
  RpcConfigurationError,
  RpcError,
  RpcPayloadTooLargeError,
  serializeRpcErrorEnvelope,
} from "../errors.ts";
import { RPC_CODES } from "../status.ts";
import { RPC_EVENTS, type RpcEventPayloadMap } from "../events.ts";
import type { CompiledRpcProcedure } from "../procedure.ts";
import { validateRpcValue } from "../schema.ts";
import { bindAbort, trackActive } from "../lifecycle.ts";
import {
  composeInterceptors,
  createRpcCallContext,
  emitRpcEvent,
  notifyRpcObservers,
} from "../shared.ts";
import { createBackpressuredReadableStream } from "../stream.ts";
import { extractQueryParam } from "../request.ts";
import { formatSseFrame } from "./http.ts";
import { isError, isString } from "@sunxjs/core/internal";

export const EMPTY_SCOPE_ERROR =
  "No @sunxjs/core ModuleRef is attached to this standalone RpcServer; use RpcModule.forRoot() or pass moduleRef to access ctx.scope.";
const textDecoder = new TextDecoder();

/** 隔离旁路日志错误，避免 Logger 故障污染 RPC 调用结果。 */
function safeLog(fn: () => void): void {
  try {
    fn();
  } catch {
    // 旁路隔离
  }
}

interface RpcCallsHost {
  readonly codec: RpcCodec;
  readonly chains: Map<string, readonly RpcInterceptor[]>;
  readonly maxBodyBytes: number;
  readonly exposeInternalErrors: boolean;
  readonly observers: RpcObserver[];
  readonly logger: Logger | undefined;
  readonly events: EventBus<RpcEventPayloadMap> | undefined;
  readonly moduleRef: ModuleRef | undefined;
  readonly activeControllers: Set<AbortController>;
  readonly activeWork: Set<Promise<unknown>>;
}

export class RpcCalls {
  constructor(private readonly host: RpcCallsHost) {}

  async handleStreamRequest(
    compiled: CompiledRpcProcedure,
    rawInput: unknown,
    request: Request,
    responseHeaders: Headers,
    getExternalSignal: (() => AbortSignal | undefined) | undefined,
    httpContext: unknown,
  ): Promise<Response> {
    const controller = new AbortController();
    const cleanupSignal = bindAbort(controller, getExternalSignal?.() ?? request.signal, 0);
    let ownedScope: ScopeContext | undefined;

    const ctx = this.createCallContext({
      procedure: compiled.path,
      kind: "stream",
      request,
      headers: request.headers,
      responseHeaders,
      signal: controller.signal,
      meta: compiled.definition.meta,
      httpContext,
      getScope: () => {
        if (!ownedScope) {
          if (!this.host.moduleRef) throw new RpcConfigurationError(EMPTY_SCOPE_ERROR);
          ownedScope = this.host.moduleRef.createScope("request");
        }
        return ownedScope;
      },
    });

    const startedAt = performance.now();
    if (this.host.events) {
      this.#emitEvent(RPC_EVENTS.StreamStarted, {
        procedure: compiled.path,
        protocol: "sunx-rpc",
        timestamp: Date.now(),
      });
    }

    // 先校验输入并跑完前置拦截器获取到可迭代源；若鉴权或入参失败，直接返回标准 HTTP 4xx/5xx 而非 200 SSE！
    let source: AsyncIterable<unknown> | Iterable<unknown>;
    try {
      const validatedInput = compiled.definition.inputSchema
        ? await validateRpcValue(compiled.definition.inputSchema, rawInput, "input")
        : rawInput;

      const chain = this.host.chains.get(compiled.path) ?? compiled.definition.interceptors;
      source = await composeInterceptors(chain, ctx, async () => {
        const iterable = await compiled.definition.handler({
          input: validatedInput,
          ctx,
          signal: ctx.signal,
        });
        if (
          iterable === null ||
          typeof iterable !== "object" ||
          (!(Symbol.asyncIterator in iterable) && !(Symbol.iterator in iterable))
        ) {
          throw new RpcError(
            RPC_CODES.Internal,
            `Stream procedure "${compiled.path}" must return an Iterable or AsyncIterable.`,
          );
        }
        return iterable as AsyncIterable<unknown> | Iterable<unknown>;
      });
    } catch (error) {
      cleanupSignal();
      if (ownedScope) await ownedScope.dispose().catch(() => undefined);
      const normalized = normalizeRpcError(error, {
        exposeInternalMessage: this.host.exposeInternalErrors,
      });
      const duration = Math.max(0, performance.now() - startedAt);
      this.#recordFailure("stream", compiled.path, duration, normalized, 0);
      return this.errorResponse(normalized, responseHeaders);
    }

    let resolveDone!: () => void;
    const donePromise = new Promise<void>((resolve) => {
      resolveDone = resolve;
    });
    this.trackActive(controller, donePromise);

    let chunks = 0;
    let settled = false;

    const finalizeStream = async (error?: unknown): Promise<void> => {
      if (settled) return;
      settled = true;
      cleanupSignal();
      const duration = Math.max(0, performance.now() - startedAt);
      if (error) {
        const normalized = normalizeRpcError(error, {
          exposeInternalMessage: this.host.exposeInternalErrors,
        });
        this.#recordFailure("stream", compiled.path, duration, normalized, chunks);
      } else {
        if (this.host.events) {
          this.#emitEvent(RPC_EVENTS.StreamCompleted, {
            procedure: compiled.path,
            protocol: "sunx-rpc",
            chunks,
            duration,
            timestamp: Date.now(),
          });
        }
        if (this.host.observers.length > 0) {
          this.#notifyObservers({
            procedure: compiled.path,
            kind: "stream",
            protocol: "sunx-rpc",
            outcome: "success",
            duration,
            chunks,
          });
        }
        safeLog(() =>
          this.host.logger?.debug("RPC stream completed", {
            event: "rpc.stream.completed",
            procedure: compiled.path,
            chunks,
            duration,
          }),
        );
      }
      if (ownedScope) {
        await ownedScope.dispose().catch(() => undefined);
      }
      resolveDone();
    };

    const outputSchema = compiled.definition.outputSchema;
    const codec = this.host.codec;
    const exposeInternal = this.host.exposeInternalErrors;

    const body = createBackpressuredReadableStream({
      source,
      signal: ctx.signal,
      transform: async (raw) => {
        const value = outputSchema ? await validateRpcValue(outputSchema, raw, "output") : raw;
        const encoded = codec.encode(value);
        const text = isString(encoded) ? encoded : textDecoder.decode(encoded);
        return formatSseFrame("data", text);
      },
      onChunkEnqueued: () => {
        chunks++;
      },
      onComplete: (streamController) => {
        streamController.enqueue(formatSseFrame("end", "{}"));
      },
      onError: (error, streamController) => {
        const normalized = normalizeRpcError(error, { exposeInternalMessage: exposeInternal });
        try {
          const envelope = JSON.stringify(serializeRpcErrorEnvelope(normalized));
          streamController.enqueue(formatSseFrame("error", envelope));
          streamController.close();
        } catch {
          // 客户端已断开
        }
      },
      onCancelAbort: () => {
        if (!controller.signal.aborted) {
          controller.abort(
            new RpcError(RPC_CODES.Canceled, "Client disconnected from RPC stream."),
          );
        }
      },
      onFinalize: finalizeStream,
      onUnexpectedPumpError: () =>
        finalizeStream(
          new RpcError(RPC_CODES.Internal, "RPC stream pump terminated unexpectedly."),
        ),
    });

    responseHeaders.set("content-type", "text/event-stream; charset=utf-8");
    responseHeaders.set("cache-control", "no-cache, no-transform");
    responseHeaders.set("connection", "keep-alive");
    return new Response(body, {
      status: 200,
      headers: responseHeaders,
    });
  }

  async executeUnary(
    compiled: CompiledRpcProcedure,
    rawInput: unknown,
    ctx: RpcCallContext,
  ): Promise<unknown> {
    const kind = compiled.definition.kind as "query" | "mutation";
    const startedAt = performance.now();

    if (this.host.events) {
      this.#emitEvent(RPC_EVENTS.CallStarted, {
        procedure: compiled.path,
        kind,
        protocol: "sunx-rpc",
        timestamp: Date.now(),
      });
    }

    try {
      const validatedInput = compiled.definition.inputSchema
        ? await validateRpcValue(compiled.definition.inputSchema, rawInput, "input")
        : rawInput;

      const chain = this.host.chains.get(compiled.path) ?? compiled.definition.interceptors;
      const rawOutput = await composeInterceptors(chain, ctx, async () => {
        if (ctx.signal.aborted) {
          throw isError(ctx.signal.reason)
            ? ctx.signal.reason
            : new RpcError(RPC_CODES.Canceled, "RPC call was canceled.");
        }
        return await compiled.definition.handler({
          input: validatedInput,
          ctx,
          signal: ctx.signal,
        });
      });

      const finalOutput = compiled.definition.outputSchema
        ? await validateRpcValue(compiled.definition.outputSchema, rawOutput, "output")
        : rawOutput;

      const duration = Math.max(0, performance.now() - startedAt);
      if (this.host.events) {
        this.#emitEvent(RPC_EVENTS.CallCompleted, {
          procedure: compiled.path,
          kind,
          protocol: "sunx-rpc",
          duration,
          timestamp: Date.now(),
        });
      }
      if (this.host.observers.length > 0) {
        this.#notifyObservers({
          procedure: compiled.path,
          kind,
          protocol: "sunx-rpc",
          outcome: "success",
          duration,
        });
      }
      safeLog(() =>
        this.host.logger?.debug("RPC call completed", {
          event: "rpc.call.completed",
          procedure: compiled.path,
          kind,
          duration,
        }),
      );
      return finalOutput;
    } catch (error) {
      const normalized = normalizeRpcError(error, {
        exposeInternalMessage: this.host.exposeInternalErrors,
      });
      const duration = Math.max(0, performance.now() - startedAt);
      this.#recordFailure(kind, compiled.path, duration, normalized);
      throw normalized;
    }
  }

  async decodeRequestInput(request: Request, method: string): Promise<unknown> {
    if (method === "GET") {
      const rawQuery = extractQueryParam(request.url, "input");
      if (rawQuery === null || rawQuery.length === 0) return undefined;
      if (rawQuery.length > this.host.maxBodyBytes) {
        throw new RpcPayloadTooLargeError(this.host.maxBodyBytes, rawQuery.length);
      }
      return this.host.codec.decode(rawQuery);
    }

    const bytes = await readLimitedBytes(
      request,
      this.host.maxBodyBytes,
      (max, actual) => new RpcPayloadTooLargeError(max, actual),
    );
    if (bytes.byteLength === 0) return undefined;
    return this.host.codec.decode(bytes);
  }

  createCallContext(args: {
    readonly procedure: string;
    readonly kind: "query" | "mutation" | "stream";
    readonly request: Request;
    readonly headers: Headers;
    readonly responseHeaders: Headers;
    readonly signal: AbortSignal;
    readonly meta: RpcProcedureMeta;
    readonly httpContext?: unknown;
    readonly getScope: () => ScopeContext;
  }): RpcCallContext {
    return createRpcCallContext({ ...args, protocol: "sunx-rpc" });
  }

  trackActive(controller: AbortController, work: Promise<unknown>): void {
    trackActive(this.host.activeControllers, this.host.activeWork, controller, work);
  }

  #recordFailure(
    kind: "query" | "mutation" | "stream",
    procedure: string,
    duration: number,
    error: RpcError,
    chunks?: number,
  ): void {
    if (this.host.events) {
      if (kind === "stream") {
        this.#emitEvent(RPC_EVENTS.StreamFailed, {
          procedure,
          protocol: "sunx-rpc",
          chunks: chunks ?? 0,
          duration,
          rpcCode: error.rpcCode,
          timestamp: Date.now(),
        });
      } else {
        this.#emitEvent(RPC_EVENTS.CallFailed, {
          procedure,
          kind,
          protocol: "sunx-rpc",
          duration,
          rpcCode: error.rpcCode,
          timestamp: Date.now(),
        });
      }
    }
    if (this.host.observers.length > 0) {
      this.#notifyObservers({
        procedure,
        kind,
        protocol: "sunx-rpc",
        outcome: "error",
        duration,
        ...(chunks !== undefined ? { chunks } : {}),
        rpcCode: error.rpcCode,
        error,
      });
    }
    safeLog(() => {
      if (error.httpStatus >= 500) {
        this.host.logger?.error(`RPC ${kind} "${procedure}" failed`, error, {
          event: kind === "stream" ? "rpc.stream.failed" : "rpc.call.failed",
          procedure,
          kind,
          rpcCode: error.rpcCode,
          duration,
        });
      } else {
        this.host.logger?.warn(`RPC ${kind} "${procedure}" rejected`, {
          event: kind === "stream" ? "rpc.stream.failed" : "rpc.call.failed",
          procedure,
          kind,
          rpcCode: error.rpcCode,
          duration,
        });
      }
    });
  }

  #emitEvent<K extends keyof RpcEventPayloadMap>(event: K, payload: RpcEventPayloadMap[K]): void {
    emitRpcEvent(this.host.events, event, payload);
  }

  #notifyObservers(observation: RpcObservation): void {
    notifyRpcObservers(this.host.observers, observation);
  }

  errorResponse(error: RpcError, headers: Headers): Response {
    headers.set("content-type", "application/json; charset=utf-8");
    return new Response(JSON.stringify(serializeRpcErrorEnvelope(error)), {
      status: error.httpStatus,
      headers,
    });
  }
}
