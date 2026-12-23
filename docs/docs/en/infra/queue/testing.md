---
title: Contract Testing
---

# Contract & Deterministic Testing (`@sunxjs/queue/testing`)

`@sunxjs/queue` ships two testing primitives so you can verify long delays and backoff retries deterministically in **0ms**, and validate any custom `QueueDriver` against the exact same behavioral contract as all built-in drivers.

## 1. Official Driver Contract Suite: `verifyQueueDriverContract()`

Passing `verifyQueueDriverContract(driver, options?)` from `@sunxjs/queue/testing` confirms that your driver conforms to every runtime invariant of `@sunxjs/queue`.

### 9 Capability-Adaptive Verification Suites

`verifyQueueDriverContract()` inspects `driver.capabilities` and adapts every assertion automatically:

1. **Basic enqueue, consume & `ack()`**: verifies job name, serialized payload, header forwarding, and 1-based `attempt`.
2. **Retry & `nack({ requeue: true })`**: verifies `attempt` increments cleanly from `1` to `2`.
3. **Delayed delivery (adapts to `capabilities.delay`)**:
   - When `true`: verifies jobs are not delivered early and arrive once due.
   - When `false`: performs a **negative honesty check**, asserting that `delay > 0` throws `QueueCapabilityError`.
4. **Priority ordering** (when `capabilities.priority === true`): verifies lower `priority` integers are consumed first.
5. **Deduplication** (when `capabilities.deduplication === true`): verifies a duplicate `deduplicationKey` returns `deduplicated: true` with the original `id` and executes only once.
6. **Job lookup & removal** (when `capabilities.jobLookup === true`): verifies `getJob()` and idempotent `removeJob()`.
7. **Dead-letter lifecycle** (when `capabilities.deadLetter === true`): verifies routing to DLQ, `listDeadLetters()`, `replayDeadLetter()` re-execution, and `purgeDeadLetters()`.
8. **Stats snapshot** (when `capabilities.stats === true`): verifies `getStats()` shape and non-negative counters.
9. **Graceful shutdown** (when `options.close === true`): calls and verifies `driver.close()`.

### `QueueDriverContractOptions` Reference

| Option | Type | Default | Description |
|---|---|---|---|
| `queuePrefix` | `string` | Random prefix | Physical queue name prefix isolating test runs from real data |
| `timeout` | `number` | `2_000` | Maximum wait per assertion in milliseconds |
| `delay` | `number` | `40` | Delay duration (ms) used by the delayed-delivery test |
| `advanceClock` | `(ms: number) => void \| Promise<void>` | `undefined` | Virtual clock hook for 0ms deterministic contract runs |
| `close` | `boolean` | `false` | Whether to invoke and verify `driver.close()` at the end |

---

## 2. Injectable Virtual Clock (`QueueClock`): 0ms Delay & Backoff Tests

Instead of calling real `Bun.sleep()` to test a 60-second delay or exponential retry backoff, implement `QueueClock` (default: `SystemQueueClock` / `systemQueueClock`) and inject it into both your driver and `createQueueManager()`:

```ts
// fake-queue-clock.ts
import type { QueueClock, QueueTimerHandle } from "@sunxjs/queue";

const TIMER_ID = Symbol("fake-timer-id");

interface TimerEntry {
  readonly id: number;
  readonly dueAt: number;
  readonly callback: () => void;
  cancelled: boolean;
}

export class FakeQueueClock implements QueueClock {
  #now: number;
  #mono = 0;
  #nextId = 1;
  readonly #timers = new Map<number, TimerEntry>();

  constructor(initialNow = 1_700_000_000_000) {
    this.#now = initialNow;
  }

  now(): number {
    return this.#now;
  }

  monotonicNow(): number {
    return this.#mono;
  }

  setTimeout(callback: () => void, delay: number): QueueTimerHandle {
    const id = this.#nextId++;
    this.#timers.set(id, {
      id,
      dueAt: this.#now + Math.max(0, delay),
      callback,
      cancelled: false,
    });
    return { unref() {}, [TIMER_ID]: id } as unknown as QueueTimerHandle;
  }

  clearTimeout(handle: QueueTimerHandle): void {
    const id = (handle as Record<symbol, number | undefined>)[TIMER_ID];
    if (id === undefined) return;
    const entry = this.#timers.get(id);
    if (entry) {
      entry.cancelled = true;
      this.#timers.delete(id);
    }
  }

  /** Advances virtual time in due-time order, flushing microtasks between timers. */
  async advance(ms: number): Promise<void> {
    const target = this.#now + Math.max(0, ms);
    while (true) {
      let next: TimerEntry | undefined;
      for (const timer of this.#timers.values()) {
        if (timer.cancelled) continue;
        if (
          timer.dueAt <= target &&
          (!next || timer.dueAt < next.dueAt || (timer.dueAt === next.dueAt && timer.id < next.id))
        ) {
          next = timer;
        }
      }
      if (!next) break;
      const delta = Math.max(0, next.dueAt - this.#now);
      this.#now = next.dueAt;
      this.#mono += delta;
      this.#timers.delete(next.id);
      next.callback();
      await flushMicrotasks();
    }
    if (target > this.#now) {
      this.#mono += target - this.#now;
      this.#now = target;
    }
    await flushMicrotasks();
  }
}

async function flushMicrotasks(rounds = 20): Promise<void> {
  for (let i = 0; i < rounds; i++) {
    await Promise.resolve();
  }
}
```

### Testing a 60s Delay + 5s Exponential Retry in 0ms

```ts
// retry-clock.test.ts — run with: bun test retry-clock.test.ts
import { expect, test } from "bun:test";
import { createQueueManager, MemoryQueueDriver } from "@sunxjs/queue";
import { FakeQueueClock } from "./fake-queue-clock.ts";

test("60s delayed job with exponential retry runs deterministically in 0ms", async () => {
  const clock = new FakeQueueClock();
  const driver = new MemoryQueueDriver({ clock });
  await using manager = createQueueManager({ driver, ownsDriver: true, clock });

  const attempts: number[] = [];
  manager.registerWorker(
    "billing",
    async (job) => {
      attempts.push(job.attempt);
      if (job.attempt === 1) throw new Error("transient failure");
    },
    {
      maxAttempts: 2,
      backoff: { type: "exponential", delay: 5_000 },
    },
  );

  await manager.start();
  await manager.queue("billing").enqueue("sync", { ok: true }, { delay: 60_000 });

  await clock.advance(59_999);
  expect(attempts).toEqual([]); // Not due yet

  await clock.advance(1);
  expect(attempts).toEqual([1]); // Fires at 60_000ms and fails attempt 1

  await clock.advance(5_000);
  expect(attempts).toEqual([1, 2]); // Retries after 5_000ms backoff and succeeds
});
```

---

## 3. Running Driver Contract Verification with `bun test`

```ts
// sqlite-queue-driver.test.ts — run with: bun test sqlite-queue-driver.test.ts
import { test } from "bun:test";
import { MemoryQueueDriver } from "@sunxjs/queue";
import { verifyQueueDriverContract } from "@sunxjs/queue/testing";
import { FakeQueueClock } from "./fake-queue-clock.ts";
import { SqliteQueueDriver } from "./sqlite-queue-driver.ts";

test("SqliteQueueDriver satisfies official QueueDriver contract", async () => {
  const clock = new FakeQueueClock();
  const driver = new SqliteQueueDriver({
    filename: ":memory:",
    pollInterval: 10,
    clock,
  });

  await verifyQueueDriverContract(driver, {
    timeout: 2_000,
    delay: 50,
    advanceClock: (ms) => clock.advance(ms),
    close: true,
  });
});

test("MemoryQueueDriver satisfies contract with FakeQueueClock in 0ms", async () => {
  const clock = new FakeQueueClock();
  const driver = new MemoryQueueDriver({ clock });

  await verifyQueueDriverContract(driver, {
    advanceClock: (ms) => clock.advance(ms),
    close: true,
  });
});
```

:::tip Testing Distributed Drivers Without Live Brokers

All built-in distributed adapters expose test-double injection hooks so you can unit-test adapter logic without spinning up Redis or RabbitMQ:
- `RedisQueueDriver`: pass an in-memory client implementing `send(command, args)` via `options.client`.
- `BullMQQueueDriver`: pass `{ Queue, Worker, UnrecoverableError }` via `options.bullmq`.
- `RabbitMQQueueDriver`: pass a mock module via `options.rabbitmqClient` or connection via `options.connection`.

:::

## Next Steps

- Return to **[Quick Start & Module Setup](/en/infra/queue/quick-start)** or **[Built-in Drivers & Reliability](/en/infra/queue/drivers-and-reliability)**.
- Review custom driver & interceptor patterns in **[Interceptors, Events, Errors & Custom Drivers](/en/infra/queue/custom-extensions)**.
