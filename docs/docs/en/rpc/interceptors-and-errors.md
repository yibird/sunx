# Interceptors, Context & Errors

`@sunxjs/rpc`'s interceptors, `RpcCallContext`, and error model work identically across **TypeScript RPC** and **Connect / gRPC-Web**.

---

## 1. `RpcCallContext` Reference

| Member | Type | Description |
|---|---|---|
| `ctx.procedure` | `string` | Flattened procedure path (e.g. `"users.getById"` or `"acme.user.v1.UserService/GetUser"`) |
| `ctx.kind` | `"query" \| "mutation" \| "stream"` | Procedure kind |
| `ctx.protocol` | `RpcProtocolKind` | Active wire protocol (`"ts-rpc"`, `"connect"`, `"grpc-web"`) |
| `ctx.request` | `Request` | Underlying Web Standard `Request` |
| `ctx.headers` | `Headers` | Incoming request headers |
| `ctx.responseHeaders` | `Headers` | Outgoing response headers merged into the final HTTP `Response` |
| `ctx.signal` | `AbortSignal` | Cooperative cancellation signal (client disconnect + timeout + shutdown) |
| `ctx.scope` | `ScopeContext` | Lazily created request-level `@sunxjs/core` DI scope (auto-disposed after Unary/Stream ends) |
| `ctx.meta` | `RpcProcedureMeta` | Readonly metadata declared via `.meta(...)` |
| `ctx.get(key)` / `ctx.set(key, val)` | Generic | Type-safe per-call state keyed by `createRpcStateKey<T>()` |
| `ctx.httpContext` | `unknown` | Underlying `@sunxjs/http` `HttpContext` when mounted via `RpcMiddleware` |

---

## 2. Onion Interceptors & Typed State

```ts
import {
  createRpcStateKey,
  defineProcedure,
  defineRpcRouter,
  RPC_CODES,
  RpcError,
  type RpcInterceptor,
} from "@sunxjs/rpc";

export interface Principal {
  readonly userId: string;
  readonly role: "member" | "admin";
}

export const PRINCIPAL_KEY = createRpcStateKey<Principal>("rpc:principal");

export const authInterceptor: RpcInterceptor = async (ctx, next) => {
  if (ctx.meta.public !== true) {
    const header = ctx.headers.get("authorization");
    if (!header?.startsWith("Bearer ")) {
      throw new RpcError(RPC_CODES.Unauthenticated, "Missing bearer token");
    }
    const principal = await verifyToken(header.slice(7));
    if (ctx.meta.role && principal.role !== ctx.meta.role) {
      throw new RpcError(RPC_CODES.PermissionDenied, "Insufficient role");
    }
    ctx.set(PRINCIPAL_KEY, principal);
  }
  const startedAt = performance.now();
  const result = await next();
  ctx.responseHeaders.set("x-rpc-duration-ms", (performance.now() - startedAt).toFixed(1));
  return result;
};
```

:::tip Using `@sunxjs/auth/rpc`

If you already use `@sunxjs/auth`, skip hand-writing auth interceptors and use `createRpcAuth(userAuth)` from `@sunxjs/auth/rpc` directly. See [Auth · RPC & Stores](/en/auth/rpc-and-stores).

:::

---

## 3. Error Hierarchy (`RpcError`) & Standard `RPC_CODES`

### `RpcError` Subclasses

| Error Class | Default HTTP | Meaning |
|---|---|---|
| `RpcError` | By `rpcCode` | Base RPC error (explicit `RpcError` or normalized unknown error) |
| `RpcConfigurationError` | 500 | Invalid route segment, duplicate key, or invalid server option |
| `RpcProcedureNotFoundError` | 404 | Unknown procedure name (`procedure`) |
| `RpcMethodNotAllowedError` | 405 | HTTP method mismatch, e.g. `GET` on a `mutation` (`method`, `allowed`) |
| `RpcValidationError` | 400 / 500 | Input (400) or output (500) schema validation failure (`direction`, `issues`) |
| `RpcCodecError` | 400 / 500 | Wire codec or Protobuf encode/decode failure |
| `RpcPayloadTooLargeError` | 413 | Request body exceeded `maxBodyBytes` (`maxBytes`, `actualBytes`) |
| `RpcTimeoutError` | 504 | Server or client call deadline exceeded (`timeoutMs`) |
| `RpcUnsupportedProtocolError` | 415 | Unsupported Content-Type, including native `application/grpc` (`contentType`) |
| `RpcClosedError` | 503 | Server is draining or closed |
| `RpcClientError` | 503 / 408 | Network failure, disconnect, or client abort (`procedure`) |

### Standard Cross-Protocol `RPC_CODES` (1:1 Connect / gRPC)

`canceled` (408 / gRPC 1), `unknown` (500 / 2), `invalid_argument` (400 / 3), `deadline_exceeded` (504 / 4), `not_found` (404 / 5), `already_exists` (409 / 6), `permission_denied` (403 / 7), `resource_exhausted` (429 / 8), `failed_precondition` (412 / 9), `aborted` (409 / 10), `out_of_range` (400 / 11), `unimplemented` (501 / 12), `internal` (500 / 13), `unavailable` (503 / 14), `data_loss` (500 / 15), `unauthenticated` (401 / 16).
