# Server Mounting & Typed Client

This chapter covers mounting `@sunxjs/rpc` via `RpcModule` or standalone `RpcServer`, and calling procedures from `createRpcClient<AppRouter>()`.

---

## 1. Server Mounting (`RpcModule` & `RpcServer`)

### `RpcModule.forRootAsync` (Recommended for Constructor Injection)

Inject singleton services directly into the router factory so handlers call domain services without `ctx.scope.resolve(...)` boilerplate:

```ts
import { z } from "zod";
import { defineModule } from "@sunxjs/core";
import { HttpFactory, HttpModule } from "@sunxjs/http";
import { cors } from "@sunxjs/http-cors";
import { defineProcedure, defineRpcRouter, RpcMiddleware, RpcModule } from "@sunxjs/rpc";
import { UsersModule, UserService } from "./modules/users/module.ts";

const rpcModule = RpcModule.forRootAsync({
  imports: [UsersModule],          // Modules exporting injected services
  inject: [UserService],
  useFactory: (users: UserService) => ({
    prefix: "/rpc",                // Mount prefix (default "/rpc")
    maxBodyBytes: 1024 * 1024,     // 1 MiB body limit
    timeoutMs: 10_000,             // Unary timeout (ms)
    exposeInternalErrors: false,   // Never leak unexpected 500 messages in production
    router: defineRpcRouter({
      users: defineRpcRouter({
        getById: defineProcedure
          .input(z.object({ id: z.string() }))
          .query(({ input }) => users.findById(input.id)),
      }),
    }),
  }),
});

const app = await HttpFactory.create(
  defineModule({
    name: "RootModule",
    imports: [
      UsersModule,
      rpcModule,
      HttpModule.forRoot({
        imports: [rpcModule],
        middleware: [cors({ origin: "https://app.example.com" }), RpcMiddleware],
        server: { port: 3000 },
      }),
    ],
  }),
);
await app.listen();
```

### Standalone `createRpcServer` (Without DI Container)

```ts
import { createRpcServer } from "@sunxjs/rpc";
import { appRouter } from "./router.ts";

const rpcServer = createRpcServer({ prefix: "/rpc", router: appRouter });

// 1) Serve directly with Bun.serve
Bun.serve({ port: 3000, fetch: rpcServer.fetch });

// 2) Direct in-process unary call (runs full validation & interceptors)
const health = await rpcServer.call("health");

// 3) Zero-port typed in-memory proxy (supports query, mutation, and stream)
const caller = rpcServer.caller({ headers: { authorization: "Bearer dev" } });
const user = await caller.users.getById.query({ id: "u-1" });
```

### `RpcServerOptions` / `RpcModuleOptions` Reference

| Option | Type | Default | Description |
|---|---|---|---|
| `router` | `RpcRouter` | **Required** | Router created with `defineRpcRouter()` |
| `prefix` | `string` | `"/rpc"` | HTTP mount prefix |
| `codec` | `RpcCodec` | `JsonRpcCodec` | Wire encoder/decoder |
| `interceptors` | `readonly RpcInterceptor[]` | `[]` | Global onion interceptors (outermost to innermost) |
| `observer` / `observers` | `RpcObserver \| readonly RpcObserver[]` | `[]` | Side-channel telemetry hooks (errors isolated) |
| `maxBodyBytes` | `number` | `1_048_576` (1 MiB) | Streaming request body byte limit (`RpcPayloadTooLargeError` / `413`) |
| `timeoutMs` | `number` | `0` (unlimited) | Server-side Unary timeout (`RpcTimeoutError` / `504`) |
| `shutdownTimeoutMs` | `number` | `10_000` | Graceful drain timeout on `close()` |
| `exposeInternalErrors` | `boolean` | `false` | Expose unknown 500 error messages to clients |

---

## 2. Typed Client (`createRpcClient<AppRouter>`)

Works in Browser, Bun, Node.js, and Deno with zero server code bundled:

```ts
import { createRpcClient, RPC_CODES, RpcClientError } from "@sunxjs/rpc";
import type { AppRouter } from "../server/router.ts";

export const rpc = createRpcClient<AppRouter>({
  baseUrl: "https://api.example.com/rpc",
  headers: async () => ({ authorization: `Bearer ${await getToken()}` }),
  timeoutMs: 8_000,
  maxGetUrlLength: 2048, // Auto-falls back to POST for long query payloads
});

// Per-call overrides (headers, timeoutMs, method, signal)
const user = await rpc.users.getById.query({ id: "u-1" }, { method: "POST", timeoutMs: 3_000 });

// Cancelable server streaming
const ac = new AbortController();
setTimeout(() => ac.abort(), 5_000);
try {
  for await (const chunk of rpc.tasks.watchJob.stream({ jobId: "j-1" }, { signal: ac.signal })) {
    console.log(chunk.pct);
  }
} catch (err) {
  if (err instanceof RpcClientError && err.rpcCode === RPC_CODES.Canceled) {
    console.log("Stream canceled by client");
  }
}
```
