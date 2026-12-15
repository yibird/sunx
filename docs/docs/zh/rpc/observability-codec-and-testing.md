# 可观测性、自定义 Codec 与测试

本章介绍如何为 `@sunxjs/rpc` 接入 Prometheus / OpenTelemetry 观测、订阅领域事件、定制序列化编解码器（`RpcCodec`），以及编写零端口端到端测试。

---

## 1. 指标、追踪与 `RPC_EVENTS`

### 接入 `@sunxjs/observability/rpc`

一行接入 `rpcTelemetry(telemetry)`，即可把 TypeScript RPC 与 Connect / gRPC-Web 的调用次数、错误率、P99 耗时与流式数据块数量统一上报到 Prometheus 或 OpenTelemetry（严格低基数标签，绝不泄露业务参数）：

```ts
import { createPrometheusTelemetry } from "@sunxjs/observability/prometheus";
import { rpcTelemetry } from "@sunxjs/observability/rpc";
import { RpcModule } from "@sunxjs/rpc";
import { appRouter } from "./router.ts";

const telemetry = createPrometheusTelemetry({ prefix: "myapp" });

export const rpcModule = RpcModule.forRoot({
  prefix: "/rpc",
  router: appRouter,
  // 旁路观测器：即使观测回调抛错也会被完全隔离，不影响业务返回
  observer: rpcTelemetry(telemetry, {
    attributes: { service: "order-api" }, // 附加自定义低基数服务标签
  }),
});
```

上报指标一览：

| 指标名 | 类型 | 标签（低基数） | 说明 |
|---|---|---|---|
| `rpc.server.calls` | Counter | `rpc.system`、`rpc.method`、`rpc.kind`、`rpc.outcome`、`rpc.status_code?`、`error.type?` | Unary 与 Stream 总调用次数 |
| `rpc.server.errors` | Counter | 同上 | 仅 `outcome === "error"` 时递增 |
| `rpc.server.duration` | Histogram (ms) | 同上 | 调用耗时或流持续时长分布 |
| `rpc.server.stream.chunks` | Counter | 同上 | 流式过程累计下发 chunk 总数 |

### 订阅 `RPC_EVENTS`（Core `EventBus`）

`RpcModule` 与 `ConnectModule` 会自动向 `@sunxjs/core` `EVENT_BUS` 发布 6 类冻结事件：

```ts
import { EVENT_BUS, Injectable, type EventBus } from "@sunxjs/core";
import { RPC_EVENTS, type RpcCallFailedEvent } from "@sunxjs/rpc";

@Injectable(EVENT_BUS)
export class RpcAuditSubscriber {
  constructor(events: EventBus) {
    events.on<RpcCallFailedEvent>(RPC_EVENTS.CallFailed, (evt) => {
      // evt 是冻结对象：包含 procedure、kind、protocol、rpcCode、durationMs
      if (evt.rpcCode === "internal") {
        alertOps(`[RPC 500] ${evt.procedure} failed in ${evt.durationMs}ms (${evt.rpcCode})`);
      }
    });
  }
}
```

| 常量键 | 事件名 | 触发时机 |
|---|---|---|
| `CallStarted` | `rpc.call.started` | Unary 调用开始 |
| `CallCompleted` | `rpc.call.completed` | Unary 调用成功完成 |
| `CallFailed` | `rpc.call.failed` | Unary 调用失败（含 `rpcCode`、`durationMs`） |
| `StreamStarted` | `rpc.stream.started` | Server Streaming 推送流建立 |
| `StreamCompleted` | `rpc.stream.completed` | Server Streaming 正常结束（含 `chunks`、`durationMs`） |
| `StreamFailed` | `rpc.stream.failed` | Server Streaming 异常中止（含 `chunks`、`rpcCode`） |

---

## 2. 自定义 `RpcCodec`

默认的 `JsonRpcCodec` 覆盖绝大多数 JSON 场景。若需要无损传输 `Date` / `BigInt` / `Map` / `Set`，实现 4 个成员的 `RpcCodec` 即可在服务端与客户端成对启用：

```ts
import { RpcCodecError, type RpcCodec } from "@sunxjs/rpc";

/** 自定义编解码器：在 JSON 之上无损保留 Date 对象 */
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
    } catch (cause) {
      // 编解码异常必须包装为 RpcCodecError，便于服务端返回 HTTP 400
      throw new RpcCodecError("Invalid DateAwareJson payload", { cause });
    }
  }
}
```

服务端与客户端同时传入 `codec: new DateAwareJsonCodec()` 即可生效。

---

## 3. 零端口测试与 Codec 契约验收（`@sunxjs/rpc/testing`）

### 示例 1：`createTestRpcClient` 零端口端到端测试

把 `@sunxjs/http` 的 `HttpApp` 或独立 `RpcServer` 直接传给 `createTestRpcClient<AppRouter>()`，无需监听 TCP 端口，即可在毫秒级内存测试中完整覆盖 CORS、日志、拦截器、校验与请求作用域：

```ts
import { expect, test } from "bun:test";
import { createTestRpcClient } from "@sunxjs/rpc/testing";
import { createTestHttpApp } from "./test-app.ts";
import type { AppRouter } from "./router.ts";

test("end-to-end RPC over in-memory HttpApp.inject()", async () => {
  const app = await createTestHttpApp();
  try {
    // 零端口直连：底层走 app.inject()，与真实 HTTP 管线完全一致
    const client = createTestRpcClient<AppRouter>(app, {
      prefix: "/rpc",
      headers: { authorization: "Bearer test-token" },
    });

    expect(await client.health.query()).toMatchObject({ ok: true });

    const created = await client.users.create.mutation({ name: "Ada" });
    expect(created.name).toBe("Ada");
  } finally {
    await app.close();
  }
});
```

### 示例 2：`verifyRpcCodecContract` 验收自定义 Codec

```ts
import { test } from "bun:test";
import { verifyRpcCodecContract } from "@sunxjs/rpc/testing";
import { DateAwareJsonCodec } from "./date-codec.ts";

test("DateAwareJsonCodec satisfies @sunxjs/rpc codec contract", () => {
  // 自动验证空对象、数组、嵌套值、Uint8Array 解码与非法输入抛出 RpcCodecError
  verifyRpcCodecContract(new DateAwareJsonCodec());
});
```
