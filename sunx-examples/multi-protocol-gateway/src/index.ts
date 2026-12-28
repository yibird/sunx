import { defineModule, Injectable } from "@sunxjs/core";
import { DevToolsModule } from "@sunxjs/devtools";
import {
  Args,
  Field,
  GraphQLModule,
  ID,
  Mutation,
  ObjectType,
  Query,
  Resolver,
} from "@sunxjs/graphql";
import {
  Controller,
  defineController,
  Get,
  HttpFactory,
  HttpModule,
  OnMessage,
  SseStream,
  WebSocket,
  type HttpContext,
  type SocketContext,
} from "@sunxjs/http";
import { compress } from "@sunxjs/http-compress";
import { decodeMsgpack, msgpack } from "@sunxjs/http-msgpack";
import { proxy } from "@sunxjs/http-proxy";
import { getWebhook, signWebhookPayload, webhook } from "@sunxjs/http-webhook";
import { defineMcpServer, McpModule } from "@sunxjs/mcp";
import { OpenApiModule } from "@sunxjs/openapi";
import { createRpcClient, defineProcedure, defineRpcRouter, RpcModule } from "@sunxjs/rpc";
import { z } from "zod";

export { decodeMsgpack, signWebhookPayload };
export const GATEWAY_WEBHOOK_SECRET = "whsec_gateway_demo_2026";

@ObjectType()
export class NoteItem {
  @Field(() => ID) id!: string;
  @Field(String) text!: string;
}

@Injectable()
export class SharedNoteStore {
  readonly #notes: NoteItem[] = [
    Object.assign(new NoteItem(), { id: "1", text: "Hello Sunx Gateway" }),
  ];

  list(): NoteItem[] {
    return [...this.#notes];
  }

  add(text: string): NoteItem {
    const item = Object.assign(new NoteItem(), { id: String(this.#notes.length + 1), text });
    this.#notes.push(item);
    return item;
  }
}

// 1. GraphQL Resolver sharing SharedNoteStore via DI
@Resolver(() => NoteItem)
@Injectable(SharedNoteStore)
export class NotesResolver {
  constructor(private readonly store: SharedNoteStore) {}

  @Query(() => [NoteItem])
  notes(): NoteItem[] {
    return this.store.list();
  }

  @Mutation(() => NoteItem)
  @Args("text", () => String)
  addNote(text: string): NoteItem {
    return this.store.add(text);
  }
}

// 2. REST @Controller sharing SharedNoteStore
@Controller("/api/notes")
@Injectable(SharedNoteStore)
export class NotesRestController {
  constructor(private readonly store: SharedNoteStore) {}

  @Get("/")
  list() {
    return { items: this.store.list(), padding: "x".repeat(1200) };
  }
}

// 3. Functional controller: SSE + Webhook endpoint
export const GatewayOpsController = defineController(
  { name: "GatewayOpsController", path: "/" },
  (r) => {
    r.get("/healthz", { static: true }, () => ({ ok: true }));
    r.sse("/events", () => {
      const stream = new SseStream();
      stream.send({ event: "hello", data: { gateway: "multi-protocol" } });
      stream.close();
      return stream;
    });
    r.post("/hooks/inbound", (ctx: HttpContext) => ({
      verified: getWebhook(ctx)?.verified ?? false,
      body: getWebhook(ctx)?.json() ?? null,
    }));
  },
);

// 4. WebSocket Gateway
@WebSocket("/ws/echo")
export class EchoGateway {
  static inject = [];

  @OnMessage()
  onMessage(ctx: SocketContext, msg: string | Uint8Array) {
    ctx.send(typeof msg === "string" ? `echo:${msg}` : msg);
  }
}

// 5. MCP Server sharing SharedNoteStore
export const NotesMcpServer = defineMcpServer(
  { name: "GatewayMcp", inject: [SharedNoteStore] },
  (b, store) => {
    b.tool("list_notes", { description: "List notes from shared store" }, () => store.list());
    b.tool(
      "create_note",
      {
        description: "Add a note to shared store",
        inputSchema: z.object({ text: z.string().min(1) }),
      },
      (args: { text: string }) => store.add(args.text),
    );
  },
);

// 6. RPC Router (Unary + Server Streaming)
export const gatewayRpcRouter = defineRpcRouter({
  version: defineProcedure.query(() => ({ protocol: "sunx-rpc", ok: true })),
  ticks: defineProcedure
    .input(z.object({ count: z.number().int().min(1).max(5) }))
    .stream(async function* ({ input }) {
      for (let i = 1; i <= input.count; i++) {
        yield { seq: i };
      }
    }),
});

export function createGatewayRpcClient(baseUrl: string) {
  return createRpcClient<typeof gatewayRpcRouter>({ baseUrl });
}

export function createMultiProtocolGateway(upstreamTarget = "http://127.0.0.1:65531") {
  const domainModule = defineModule({
    name: "GatewayDomainModule",
    providers: [
      SharedNoteStore,
      NotesResolver,
      NotesRestController,
      GatewayOpsController,
      EchoGateway,
      NotesMcpServer,
    ],
    exports: [SharedNoteStore, NotesMcpServer],
  });

  return HttpFactory.create(
    defineModule({
      name: "MultiProtocolGatewayRoot",
      imports: [
        domainModule,
        GraphQLModule.forRoot({ path: "/graphql" }),
        RpcModule.forRoot({ router: gatewayRpcRouter, prefix: "/rpc" }),
        McpModule.forRoot({
          path: "/mcp",
          serverInfo: { name: "sunx-multi-gateway", version: "1.0.0" },
          modules: [domainModule],
        }),
        OpenApiModule.forRoot({ title: "Multi-Protocol Gateway", version: "1.0.0" }),
        DevToolsModule.forRoot({ path: "/__sunx", allowInProduction: true }),
        HttpModule.forRoot({
          logRoutes: false,
          banner: false,
          session: false,
          middleware: [
            compress({ threshold: 256 }),
            msgpack(),
            // Note (0.0.5 bug): HttpServer unmatchedChain ignores middleware.matchPaths, causing webhook()
            // to intercept GraphQL/RPC/Proxy routes with 401; skip() scopes it cleanly on 0.0.5.
            webhook({
              secret: GATEWAY_WEBHOOK_SECRET,
              preset: "stripe",
              skip: (ctx) => ctx.path !== "/hooks/inbound",
            }),
            proxy({ prefix: "/upstream", stripPrefix: true, target: upstreamTarget }),
          ],
        }),
      ],
    }),
    { logger: false },
  );
}

if (import.meta.main) {
  await using app = await createMultiProtocolGateway();
  const srv = await app.listen(3011);
  console.log("Multi-protocol gateway listening at", srv.url);
}
