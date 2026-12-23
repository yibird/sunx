---
title: 契约测试
---

# 契约测试（`@sunxjs/email/testing`）

无论是为团队编写新的第三方 `EmailTransport`，还是封装主备故障转移/限流包装器，都建议直接接入 `@sunxjs/email/testing` 导出的 `verifyEmailTransportContract(transport, options)`。该函数**不依赖特定测试框架**（可在 `bun test`、Vitest 或独立脚本中直接 `await`），失败时抛出携带用例名的 `Error`。

---

## 1. 六大自动验证维度

调用一次 `verifyEmailTransportContract()` 会自动覆盖以下 6 项核心契约：

1. **传输器基本形态**：`name` 为非空字符串、`send()` 为可调用函数；
2. **单封全字段发送**：`text` + `html` + 自定义 `headers` + `tags` + `idempotencyKey`，校验非空 `id`、`result.transport === transport.name` 与 `accepted`；
3. **多收件人路由**：`to` 数组 + `cc` + `bcc` + `replyTo`，断言所有收件人邮箱均包含在 `accepted` 中；
4. **附件与内联图片**：UTF-8 文本附件 + 二进制 PNG 内联 `cid:` 图片附件；
5. **可选 `sendBatch()`**：空数组 `[]` 返回长度为 `0` 的数组，以及多封批量发送的结果数量、顺序与收件人一一对齐；
6. **可选 `verify()` 与幂等 `close()`**：`verify` 省略时自动探测（抛出 `EmailCapabilityError` 视为合规）；`close: true` 时连续两次调用 `close()` 校验幂等性。

---

## 2. `EmailTransportContractOptions` 选项表

| 选项 | 类型 | 默认值 | 说明 |
|---|---|---|---|
| `from` | `EmailAddressInput` | `{ name: "Sunx Contract", address: "sender@example.com" }` | 契约用例使用的发件人地址 |
| `to` | `EmailAddressInput` | `"recipient@example.com"` | 契约用例使用的主收件人地址 |
| `sendBatch` | `boolean` | `typeof transport.sendBatch === "function"` | 是否校验原生 `sendBatch()` |
| `verify` | `boolean` | `undefined`（自动探测） | `true` 强制成功；`false` 跳过；省略时允许抛出 `EmailCapabilityError` |
| `close` | `boolean` | `false` | 设为 `true` 时连续两次调用 `close()` 验证幂等性 |

---

## 3. 完整 `bun test` 契约验收示例

下面的测试文件同时对前文实现的 `PostmarkEmailTransport`（注入离线 Mock `fetch`）与 `FailoverEmailTransport` 执行官方契约测试，无需真实外网请求即可完整验收：

```ts
// custom-transports.contract.test.ts — 运行命令：bun test custom-transports.contract.test.ts
import { describe, test } from "bun:test";
import { MemoryEmailTransport } from "@sunxjs/email";
import { verifyEmailTransportContract } from "@sunxjs/email/testing";
import { FailoverEmailTransport } from "./failover-transport.ts";
import { PostmarkEmailTransport, type FetchLike } from "./postmark-transport.ts";

function createMockPostmarkFetch(): FetchLike {
  let seq = 0;
  return async (input, init) => {
    const url = String(input);

    if (url.endsWith("/server")) {
      return Response.json({ ID: 1, Name: "Sunx Test Server" });
    }
    if (url.endsWith("/email/batch")) {
      const items = JSON.parse(String(init?.body ?? "[]")) as unknown[];
      return Response.json(
        items.map(() => ({ MessageID: `pm_batch_${++seq}`, ErrorCode: 0, Message: "OK" })),
      );
    }
    if (url.endsWith("/email")) {
      return Response.json({ MessageID: `pm_single_${++seq}`, ErrorCode: 0, Message: "OK" });
    }
    return new Response("Not Found", { status: 404 });
  };
}

describe("自定义 EmailTransport 官方契约验证", () => {
  test("PostmarkEmailTransport 满足单发、批量与 verify 契约", async () => {
    const transport = new PostmarkEmailTransport({
      serverToken: "pm-test-token",
      fetch: createMockPostmarkFetch(),
    });

    await verifyEmailTransportContract(transport, {
      sendBatch: true,
      verify: true,
      close: false,
    });
  });

  test("FailoverEmailTransport 满足单发、批量、verify 与幂等 close 契约", async () => {
    const transport = new FailoverEmailTransport({
      primary: new MemoryEmailTransport({ name: "primary-mem" }),
      fallback: new MemoryEmailTransport({ name: "fallback-mem" }),
    });

    await verifyEmailTransportContract(transport, {
      sendBatch: true,
      verify: true,
      close: true,
    });
  });
});
```

---

## 4. 业务单测实践：确定性重试测试（`EmailClock`）

结合 `MailerOptions.clock` 与伪造时钟，可以在不到 1 毫秒内精确验证业务重试配置（`delay`、`maxDelay`、`jitter`）而不会让 CI 变慢或抖动：

```ts
// retry-clock.test.ts — 运行命令：bun test retry-clock.test.ts
import { describe, expect, test } from "bun:test";
import {
  createMailer,
  EmailTransportError,
  type EmailClock,
  type EmailTransport,
} from "@sunxjs/email";

function createFakeClock() {
  let monotonic = 0;
  const delays: number[] = [];

  const clock: EmailClock = {
    now: () => 1_700_000_000_000 + monotonic,
    monotonicNow: () => monotonic,
    async sleep(ms: number, signal?: AbortSignal) {
      if (signal?.aborted) throw signal.reason ?? new Error("Aborted");
      delays.push(ms);
      monotonic += ms;
    },
  };

  return { clock, delays };
}

describe("确定性指数退避重试", () => {
  test("按 200ms -> 400ms 退避并在第 3 次成功", async () => {
    const { clock, delays } = createFakeClock();
    let attempts = 0;

    const flakyTransport: EmailTransport = {
      name: "flaky-http",
      async send(message) {
        attempts++;
        if (attempts < 3) {
          throw new EmailTransportError("flaky-http", "Rate limited", {
            retryable: true,
            statusCode: 429,
          });
        }
        return {
          id: "msg_ok_3",
          transport: "flaky-http",
          accepted: message.to.map((item) => item.address),
        };
      },
    };

    const mailer = createMailer({
      from: "no-reply@example.com",
      transport: flakyTransport,
      clock,
      retry: { maxAttempts: 3, delay: 200, maxDelay: 2_000, jitter: false },
    });

    const result = await mailer.send({
      to: "user@example.com",
      subject: "Retry demo",
      text: "Hello",
    });

    expect(result.id).toBe("msg_ok_3");
    expect(attempts).toBe(3);
    expect(delays).toEqual([200, 400]);
  });
});
```

---

## 导航

- [快速开始与模块配置](/infra/email/quick-start)
- [Mailer 核心 API 与消息发送](/infra/email/mailer-and-messages)
- [内置传输器](/infra/email/transports)
- [模板与发送安全](/infra/email/templates-and-safety)
- [自定义传输器、观测与错误](/infra/email/custom-extensions)
