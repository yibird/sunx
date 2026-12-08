# Interceptors, Telemetry & Custom Extensions

`@sunx/rpc` shares one unified interceptor, observability, error-code, and event contract across **both TypeScript RPC and Connect / gRPC-Web** — write authentication, audit logging, or metrics once and apply them everywhere.

---

## 1. Onion Interceptors (`RpcInterceptor`) & Typed Context State

`RpcInterceptor` runs outside-in at both global (`RpcServerOptions.interceptors`) and procedure (`defineProcedure.use(...)`) scopes for both unary and streaming calls. Use `createRpcStateKey<T>()` to pass authenticated principals without string key collisions:

```ts
import {
  createRpcStateKey,
  defineProcedure,
  defineRpcRouter,
  RPC_CODES,
  RpcError,
  type RpcInterceptor,
} from "@sunx/rpc";

export interface AuthPrincipal {
  readonly userId: string;
  readonly role: "user" | "admin";
}

export const AUTH_PRINCIPAL = createRpcStateKey<AuthPrincipal>("rpc:auth-principal");

export const authInterceptor: RpcInterceptor = async (ctx, next) => {
  if (ctx.meta.public === true) return next();

  const header = ctx.headers.get("authorization");
  if (!header?.startsWith("Bearer ")) {
    throw new RpcError(RPC_CODES.Unauthenticated, "Missing bearer token");
  }

  const principal = await verifyJwt(header.slice(7));
  if (ctx.meta.role && principal.role !== ctx.meta.role) {
    throw new RpcError(RPC_CODES.PermissionDenied, "Insufficient permissions");
  }

  ctx.set(AUTH_PRINCIPAL, principal);
  const startedAt = performance.now();
  const result = await next();
  ctx.responseHeaders.set("x-rpc-duration-ms", (performance.now() - startedAt).toFixed(1));
  return result;
};

export const adminRouter = defineRpcRouter({
  status: defineProcedure
    .meta({ public: true })
    .query(() => ({ ready: true })),

  banUser: defineProcedure
    .meta({ role: "admin" })
    .input((v) => v as { userId: string })
    .mutation(({ input, ctx }) => {
      const operator = ctx.get(AUTH_PRINCIPAL)!;
      return { banned: input.userId, by: operator.userId };
    }),
});
```

:::tip Pre-Stream Auth Errors Return Real HTTP Status Codes

For `stream` procedures, input validation and interceptors execute **before** committing the `200 text/event-stream` response header. Rejected calls immediately receive a proper HTTP `401` / `403` error instead of opening a broken SSE stream.

:::

---

## 2. Observability Bridge (`@sunx/observability/rpc`)

Wire low-cardinality RPC RED metrics and stream chunk counters into Prometheus or OpenTelemetry in one line via `rpcTelemetry(telemetry)`:

```ts
import { createPrometheusTelemetry } from "@sunx/observability/prometheus";
import { rpcTelemetry } from "@sunx/observability/rpc";
import { RpcModule } from "@sunx/rpc";

const telemetry = createPrometheusTelemetry({ prefix: "myapp" });

const rpcModule = RpcModule.forRoot({
  router: appRouter,
  observer: rpcTelemetry(telemetry, {
    attributes: { service: "order-api" },
  }),
});
```

Emitted metrics:

| Metric | Type | Low-Cardinality Attributes | Description |
|---|---|---|---|
| `rpc.server.calls` | Counter | `rpc.system`, `rpc.method`, `rpc.kind`, `rpc.outcome`, `rpc.status_code?`, `error.code?` | Total unary & stream RPC invocations |
| `rpc.server.errors` | Counter | Same | Incremented only when `outcome === "error"` |
| `rpc.server.duration` | Histogram (ms) | Same | Call or full stream duration |
| `rpc.server.stream.chunks` | Counter | Same | Total chunks yielded by streaming procedures |

Both `RpcModule` and `ConnectModule` also emit all 6 frozen `RPC_EVENTS` on `@sunx/core`'s `EVENT_BUS`:
`rpc.call.started`, `rpc.call.completed`, `rpc.call.failed`, `rpc.stream.started`, `rpc.stream.completed`, `rpc.stream.failed`.

---

## 3. Custom `RpcCodec` & Contract Verification (`@sunx/rpc/testing`)

Implement the 4-member `RpcCodec` interface to support `Date`/`BigInt`/`Map`/`Set` preservation or payload compression, and verify it with `verifyRpcCodecContract()`:

```ts
import { RpcCodecError, type RpcCodec } from "@sunx/rpc";

export class DateAwareJsonCodec implements RpcCodec {
  readonly name = "date-json";
  readonly contentType = "application/vnd.sunx.date+json";

  encode(value: unknown): string {
    return JSON.stringify(value, (_key, val) =>
      val instanceof Date ? { __sunxDate: val.toISOString() } : val,
    );
  }

  decode(raw: string | Uint8Array): unknown {
    const text = typeof raw === "string" ? raw : new TextDecoder().decode(raw);
    try {
      return JSON.parse(text, (_key, val) => {
        if (val && typeof val === "object" && "__sunxDate" in val) {
          return new Date((val as { __sunxDate: string }).__sunxDate);
        }
        return val;
      });
    } catch (error) {
      throw new RpcCodecError("Invalid DateAwareJson payload", { cause: error });
    }
  }
}
```

```ts
import { test } from "bun:test";
import { verifyRpcCodecContract } from "@sunx/rpc/testing";
import { DateAwareJsonCodec } from "./date-codec.ts";

test("DateAwareJsonCodec satisfies @sunx/rpc codec contract", () => {
  verifyRpcCodecContract(new DateAwareJsonCodec());
});
```

---

## 4. Error Codes (`SXP12000`–`SXP12010`) & Canonical `RPC_CODES`

| Constant | Code | HTTP Status | Meaning |
|---|---|---|---|
| `RPC_ERROR_CODES.Rpc` | `SXP12000` | Mapped by `rpcCode` | Domain `RpcError` or unexpected internal failure |
| `RPC_ERROR_CODES.Configuration` | `SXP12001` | 500 | Invalid router segment, duplicate procedure, or invalid options |
| `RPC_ERROR_CODES.ProcedureNotFound` | `SXP12002` | 404 | Procedure path does not exist |
| `RPC_ERROR_CODES.MethodNotAllowed` | `SXP12003` | 405 | Wrong HTTP verb (e.g., GET sent to a mutation) |
| `RPC_ERROR_CODES.Validation` | `SXP12004` | 400 / 500 | Input (400) or output (500) schema validation failure with `issues` |
| `RPC_ERROR_CODES.Codec` | `SXP12005` | 400 / 500 | Codec or Protobuf encode/decode failure |
| `RPC_ERROR_CODES.PayloadTooLarge` | `SXP12006` | 413 | Request body exceeded `maxBodyBytes` |
| `RPC_ERROR_CODES.Timeout` | `SXP12007` | 504 | Server or client call timed out |
| `RPC_ERROR_CODES.UnsupportedProtocol` | `SXP12008` | 415 | Unsupported Content-Type (including native `application/grpc`) |
| `RPC_ERROR_CODES.Closed` | `SXP12009` | 503 | Server is draining or closed |
| `RPC_ERROR_CODES.ClientTransport` | `SXP12010` | 503 / 408 | Network transport failure or client abort |

`RPC_CODES` mirrors all 16 canonical Connect / gRPC status codes (`canceled`, `unknown`, `invalid_argument`, `deadline_exceeded`, `not_found`, `already_exists`, `permission_denied`, `resource_exhausted`, `failed_precondition`, `aborted`, `out_of_range`, `unimplemented`, `internal`, `unavailable`, `data_loss`, `unauthenticated`).

## Next Steps

- [Architecture & TypeScript End-to-End RPC](./)
- [Connect & gRPC-Web (Protobuf)](./connect-and-grpc-web)
