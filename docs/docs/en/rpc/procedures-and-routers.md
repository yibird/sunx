# Procedures & Routers

Every RPC endpoint in `@sunxjs/rpc` is constructed with the immutable `defineProcedure` builder and organized into nested namespaces with `defineRpcRouter`.

---

## 1. Procedure Kinds (`query` / `mutation` / `stream`)

| Kind | HTTP Transport | Semantics | Guardrails |
|---|---|---|---|
| **`query`** | `GET /rpc/<name>?input=...` (auto-switches to `POST` above `maxGetUrlLength`) | Read-only, cache-friendly | Accepts `GET` and `POST` |
| **`mutation`** | `POST /rpc/<name>` only | State-changing operations | Rejects `GET` with `RpcMethodNotAllowedError` (`405 Method Not Allowed`) |
| **`stream`** | `POST` or `GET`, responds with `text/event-stream` (SSE) | Live progress, AI token streams, notifications | Returns `AsyncIterable` / `Iterable`; cooperative cancellation via `signal` |

---

## 2. `defineProcedure` Builder API

`defineProcedure` is immutable: `.input()`, `.output()`, `.meta()`, and `.use()` always return a new builder so you can safely compose reusable base procedures.

| Method | Signature | Description |
|---|---|---|
| `.input(schema)` | `input<TSchema>(schema)` | Validates incoming input (Standard Schema v1 or plain `(raw) => T` validator); throws `RpcValidationError` (`400`) with structured `issues` on failure |
| `.output(schema)` | `output<TSchema>(schema)` | Optional output schema guard preventing accidental field leaks; throws `RpcValidationError` (`500`) on mismatch |
| `.meta(record)` | `meta(record)` | Shallow-merges readonly metadata onto `ctx.meta` for interceptors |
| `.use(interceptor)` | `use(interceptor)` | Attaches a procedure-level onion interceptor (runs inside global interceptors) |
| `.query(handler)` | `query(({ input, ctx, signal }) => output)` | Finalizes a `query` procedure |
| `.mutation(handler)` | `mutation(({ input, ctx, signal }) => output)` | Finalizes a `mutation` procedure |
| `.stream(handler)` | `stream(async function* ({ input, ctx, signal }) { yield chunk; })` | Finalizes a server-streaming procedure |

### Example 1: Reusable Base Procedure with Input/Output Schemas

```ts
import { z } from "zod";
import { defineProcedure, defineRpcRouter, type RpcInterceptor } from "@sunxjs/rpc";

const timingInterceptor: RpcInterceptor = async (ctx, next) => {
  const startedAt = performance.now();
  const result = await next();
  ctx.responseHeaders.set("x-proc-ms", (performance.now() - startedAt).toFixed(1));
  return result;
};

// Reusable immutable base procedure for admin operations
const adminProcedure = defineProcedure
  .meta({ role: "admin", audit: true })
  .use(timingInterceptor);

const CreateUserInput = z.object({
  name: z.string().min(2),
  email: z.string().email(),
});

const PublicUserOutput = z.object({
  id: z.string(),
  name: z.string(),
  email: z.string(),
});

export const adminUsersRouter = defineRpcRouter({
  createUser: adminProcedure
    .input(CreateUserInput)
    .output(PublicUserOutput)
    .mutation(async ({ input, ctx }) => {
      const repo = await ctx.scope.resolve(UserRepository);
      return repo.create(input);
    }),
});
```

### Example 2: Plain Function Validator & Server Streaming

```ts
import { defineProcedure, RPC_CODES, RpcError } from "@sunxjs/rpc";

// Zero-dependency validator function
function parseJobId(raw: unknown): { readonly jobId: string } {
  if (typeof raw !== "object" || raw === null || typeof (raw as { jobId?: unknown }).jobId !== "string") {
    throw new RpcError(RPC_CODES.InvalidArgument, "jobId string is required");
  }
  return { jobId: (raw as { jobId: string }).jobId };
}

export const watchJob = defineProcedure
  .input(parseJobId)
  .stream(async function* ({ input, signal }) {
    for (let pct = 0; pct <= 100; pct += 25) {
      // Stop immediately when client disconnects or server shuts down
      if (signal.aborted) return;
      yield { jobId: input.jobId, pct };
      await Bun.sleep(200);
    }
  });
```

---

## 3. Router Composition (`defineRpcRouter` / `mergeRpcRouters`)

```ts
import { defineRpcRouter, mergeRpcRouters } from "@sunxjs/rpc";
import { usersRouter } from "./modules/users/router.ts";
import { ordersRouter } from "./modules/orders/router.ts";
import { billingRouter } from "./modules/billing/router.ts";

// Nest routers under namespaces ("users.*", "orders.*")
const coreRouter = defineRpcRouter({
  users: usersRouter,
  orders: ordersRouter,
});

// Merge top-level routers (duplicate keys fail fast with RpcConfigurationError)
export const appRouter = mergeRpcRouters(
  coreRouter,
  defineRpcRouter({ billing: billingRouter }),
);
```

| Helper | Description |
|---|---|
| `defineRpcRouter(routes)` | Validates segment names (`/^[A-Za-z0-9_-]+$/`, blocking `__proto__`, `constructor`, `prototype`, `then`, `toJSON`) and freezes the router |
| `mergeRpcRouters(...routers)` | Merges multiple routers while preserving full end-to-end TypeScript inference |
| `flattenRpcRouter(router)` | Flattens a nested router into `Map<string, CompiledRpcProcedure>` |
| `isRpcProcedure` / `isRpcRouter` | Runtime type guards |
