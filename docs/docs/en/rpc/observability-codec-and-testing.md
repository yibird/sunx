# Telemetry, Custom Codecs & Testing

---

## 1. Metrics, Tracing & `RPC_EVENTS`

Wire `@sunxjs/observability/rpc` in one line to export low-cardinality RPC metrics and server spans to Prometheus or OpenTelemetry:

```ts
import { createPrometheusTelemetry } from "@sunxjs/observability/prometheus";
import { rpcTelemetry } from "@sunxjs/observability/rpc";
import { RpcModule } from "@sunxjs/rpc";
import { appRouter } from "./router.ts";

const telemetry = createPrometheusTelemetry({ prefix: "myapp" });

export const rpcModule = RpcModule.forRoot({
  prefix: "/rpc",
  router: appRouter,
  observer: rpcTelemetry(telemetry, { attributes: { service: "order-api" } }),
});
```

| Metric | Type | Labels (Low-Cardinality) | Description |
|---|---|---|---|
| `rpc.server.calls` | Counter | `rpc.system`, `rpc.method`, `rpc.kind`, `rpc.outcome`, `rpc.status_code?`, `error.type?` | Total Unary and Stream calls |
| `rpc.server.errors` | Counter | Same as above | Incremented when `outcome === "error"` |
| `rpc.server.duration` | Histogram (ms) | Same as above | Call or stream duration distribution |
| `rpc.server.stream.chunks` | Counter | Same as above | Total emitted stream chunks |

`RpcModule` and `ConnectModule` also publish 6 frozen `RPC_EVENTS` on `@sunxjs/core` `EVENT_BUS`:
`rpc.call.started`, `rpc.call.completed`, `rpc.call.failed`, `rpc.stream.started`, `rpc.stream.completed`, `rpc.stream.failed`.

---

## 2. Custom `RpcCodec`

Implement the 4-member `RpcCodec` interface to preserve `Date`, `BigInt`, `Map`, or custom binary encodings:

```ts
import { RpcCodecError, type RpcCodec } from "@sunxjs/rpc";

export class DateAwareJsonCodec implements RpcCodec {
  readonly name = "date-json";
  readonly contentType = "application/vnd.sunx.date+json";

  encode(value: unknown): string {
    return JSON.stringify(value, (_k, v) => (v instanceof Date ? { __d: v.toISOString() } : v));
  }

  decode(raw: string | Uint8Array): unknown {
    const text = typeof raw === "string" ? raw : new TextDecoder().decode(raw);
    try {
      return JSON.parse(text, (_k, v) => (v && typeof v === "object" && "__d" in v ? new Date(v.__d) : v));
    } catch (cause) {
      throw new RpcCodecError("Invalid DateAwareJson payload", { cause });
    }
  }
}
```

---

## 3. Zero-Port Integration & Contract Testing (`@sunxjs/rpc/testing`)

```ts
import { expect, test } from "bun:test";
import { createTestRpcClient, verifyRpcCodecContract } from "@sunxjs/rpc/testing";
import { DateAwareJsonCodec } from "./date-codec.ts";
import type { AppRouter } from "./router.ts";

test("in-memory RPC end-to-end test", async () => {
  const app = await createTestHttpApp();
  try {
    const client = createTestRpcClient<AppRouter>(app, { prefix: "/rpc" });
    expect(await client.health.query()).toMatchObject({ ok: true });
  } finally {
    await app.close();
  }
});

test("custom codec contract", () => {
  verifyRpcCodecContract(new DateAwareJsonCodec());
});
```
