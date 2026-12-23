---
title: Contract Testing
---

# Contract Testing (`@sunxjs/email/testing`)

Whenever you build a custom `EmailTransport` or a composable wrapper (such as failover or domain allowlisting), run `verifyEmailTransportContract(transport, options)` from `@sunxjs/email/testing`. It is **test-framework agnostic** (`await` it inside `bun test`, Vitest, or a standalone script) and throws a descriptive `Error` tagged with the failing case name.

---

## 1. Six Verified Contract Dimensions

A single call to `verifyEmailTransportContract()` automatically verifies:

1. **Transport shape**: non-empty `name` string and callable `send()`;
2. **Single full-featured message**: `text` + `html` + custom `headers` + `tags` + `idempotencyKey`, checking non-empty `id`, `result.transport === transport.name`, and `accepted`;
3. **Multi-recipient routing**: `to` array + `cc` + `bcc` + `replyTo`, verifying every recipient appears in `accepted`;
4. **Attachments & inline `cid:` images**: UTF-8 text attachment plus binary PNG inline image with `cid`;
5. **Optional `sendBatch()`**: empty array `[]` returns length `0`, and multi-item batches return matching counts, IDs, and accepted recipients;
6. **Optional `verify()` & idempotent `close()`**: auto-probes `verify()` when omitted (accepting `EmailCapabilityError`); calls `close()` twice when `close: true` to enforce idempotency.

---

## 2. `EmailTransportContractOptions` Reference

| Option | Type | Default | Description |
|---|---|---|---|
| `from` | `EmailAddressInput` | `{ name: "Sunx Contract", address: "sender@example.com" }` | Sender address used across contract test cases |
| `to` | `EmailAddressInput` | `"recipient@example.com"` | Primary recipient address used across contract test cases |
| `sendBatch` | `boolean` | `typeof transport.sendBatch === "function"` | Whether to verify native `sendBatch()` |
| `verify` | `boolean` | `undefined` (auto-probe) | `true` requires success; `false` skips; omitted allows `EmailCapabilityError` |
| `close` | `boolean` | `false` | When `true`, calls `close()` twice to verify idempotency |

---

## 3. Complete `bun test` Contract Verification Example

This runnable `bun test` suite verifies both `PostmarkEmailTransport` (with an offline mock `fetch`) and `FailoverEmailTransport` with zero external network calls:

```ts
// custom-transports.contract.test.ts — run with: bun test custom-transports.contract.test.ts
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

describe("Custom EmailTransport Contract Verification", () => {
  test("PostmarkEmailTransport passes send, batch, and verify contracts", async () => {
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

  test("FailoverEmailTransport passes send, batch, verify, and idempotent close contracts", async () => {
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

## 4. Unit Testing Services: Deterministic Retries with `EmailClock`

Injecting a fake `EmailClock` via `MailerOptions.clock` lets you assert exact exponential backoff schedules (`delay`, `maxDelay`, `jitter`) and `AbortSignal` aborts in under 1 millisecond without flaky real timers:

```ts
// retry-clock.test.ts — run with: bun test retry-clock.test.ts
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

describe("Deterministic exponential backoff", () => {
  test("backs off 200ms -> 400ms and succeeds on attempt 3", async () => {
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

## Navigation

- [Quick Start & Module Setup](/en/infra/email/quick-start)
- [Mailer API & Sending Messages](/en/infra/email/mailer-and-messages)
- [Built-in Transports](/en/infra/email/transports)
- [Templates & Delivery Safety](/en/infra/email/templates-and-safety)
- [Custom Transports, Observability & Errors](/en/infra/email/custom-extensions)
