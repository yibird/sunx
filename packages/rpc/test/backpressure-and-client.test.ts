import { describe, expect, test } from "bun:test";
import {
  createRpcClient,
  createRpcServer,
  defineProcedure,
  defineRpcRouter,
  RPC_CODES,
  RPC_ERROR_CODES,
  RpcClientError,
  type RpcRouter,
} from "../index.ts";
import { createTestRpcClient } from "../src/testing/contracts.ts";

describe("@sunx/rpc SSE backpressure & upstream finalization", () => {
  test("cancelling a stream calls a custom iterator's return exactly once", async () => {
    let returns = 0;
    const source: Iterable<number> = {
      [Symbol.iterator]: () => ({
        next: () => ({ value: 1, done: false }),
        return() {
          returns++;
          return { value: undefined, done: true };
        },
      }),
    };
    const server = createRpcServer({
      router: defineRpcRouter({ items: defineProcedure.stream(() => source) }),
    });
    try {
      const response = await server.fetch(
        new Request("http://local/rpc/items", { method: "POST" }),
      );
      await response.body!.cancel();
      await server.drain();
      expect(returns).toBe(1);
    } finally {
      await server.close();
    }
  });

  test("pauses the upstream producer while the client is not draining the SSE body", async () => {
    let produced = 0;
    const router = defineRpcRouter({
      flood: defineProcedure.stream(async function* () {
        for (let i = 0; i < 1000; i++) {
          produced++;
          yield { i };
        }
      }),
    });

    const server = createRpcServer({ router });
    const res = await server.fetch(new Request("http://sunx.test/rpc/flood", { method: "POST" }));
    expect(res.status).toBe(200);

    // 不读取响应体：背压生效时上游最多推进到「队列高水位 + 1 帧在途」，而不是一口气产出 1000 条
    await new Promise((resolve) => setTimeout(resolve, 60));
    expect(produced).toBeGreaterThan(0);
    expect(produced).toBeLessThanOrEqual(4);

    // 下游开始消费后上游恢复推进，流完整收尾
    const text = await res.text();
    expect(produced).toBe(1000);
    expect(text).toContain("event: end");
    expect(text.match(/event: data/g)?.length).toBe(1000);

    await server.close();
  });

  test("finalizes the upstream iterator when the stream errors outside the producer", async () => {
    let finalized = 0;
    const rejectSecond = (value: unknown): { n: number } => {
      const n = (value as { n?: unknown }).n;
      if (n === 2) throw new Error("output rejected for n=2");
      return { n: n as number };
    };

    const router = defineRpcRouter({
      leaky: defineProcedure.output(rejectSecond).stream(async function* () {
        try {
          yield { n: 1 };
          yield { n: 2 };
          yield { n: 3 };
        } finally {
          finalized++;
        }
      }),
    });

    const server = createRpcServer({ router });
    const res = await server.fetch(new Request("http://sunx.test/rpc/leaky", { method: "POST" }));
    expect(res.status).toBe(200);

    const text = await res.text();
    // 第 1 帧已送达，第 2 帧输出校验失败 -> 错误帧
    expect(text).toContain("event: data");
    expect(text).toContain("event: error");
    // 关键断言：上游迭代器的 finally 必须被执行（否则订阅/定时器/句柄泄漏到进程结束）
    expect(finalized).toBe(1);

    await server.close();
  });

  test("finalizes the upstream iterator when the server drains mid-stream", async () => {
    let finalized = 0;
    const router = defineRpcRouter({
      // 故意忽略 signal 的无限生产者：停机中止后迭代器仍悬停在 yield 上，
      // 只有显式调用 return() 才会触发 finally（否则资源泄漏到进程结束）
      forever: defineProcedure.stream(async function* () {
        try {
          while (true) {
            yield { n: 1 };
            await new Promise((resolve) => setTimeout(resolve, 5));
          }
        } finally {
          finalized++;
        }
      }),
    });

    const server = createRpcServer({ router });
    const res = await server.fetch(new Request("http://sunx.test/rpc/forever", { method: "POST" }));
    expect(res.status).toBe(200);

    // 让泵先跑起来并被背压卡住，然后触发优雅停机中止
    await new Promise((resolve) => setTimeout(resolve, 30));
    await server.drain(200);
    expect(finalized).toBe(1);

    await res.body?.cancel().catch(() => undefined);
    await server.close();
  });
});

describe("@sunx/rpc client stream timeout", () => {
  const buildRouter = (onFinalize: () => void) =>
    defineRpcRouter({
      silent: defineProcedure.stream(async function* ({ signal }) {
        try {
          yield { n: 1 };
          await new Promise<void>((resolve) => {
            const timer = setTimeout(resolve, 5_000);
            signal.addEventListener("abort", () => {
              clearTimeout(timer);
              resolve();
            });
          });
          yield { n: 2 };
        } finally {
          onFinalize();
        }
      }),
    });

  test("reports Timeout consistently before response headers arrive", async () => {
    const router = buildRouter(() => undefined);
    const client = createRpcClient<typeof router>({
      baseUrl: "http://local/rpc",
      timeoutMs: 20,
      fetch: (req) =>
        new Promise((_resolve, reject) =>
          req.signal.addEventListener("abort", () => reject(req.signal.reason), { once: true }),
        ),
    });
    await expect(client.silent.stream()[Symbol.asyncIterator]().next()).rejects.toMatchObject({
      rpcCode: RPC_CODES.DeadlineExceeded,
      code: RPC_ERROR_CODES.Timeout,
      httpStatus: 504,
    });
  });

  test("honors per-call timeoutMs on a stream call", async () => {
    let finalized = 0;
    const router = buildRouter(() => {
      finalized++;
    });
    const server = createRpcServer({ router });
    const client = createTestRpcClient<typeof router>(server);

    const startedAt = performance.now();
    const received: Array<{ n: number }> = [];
    let caught: unknown;
    try {
      for await (const chunk of client.silent.stream(undefined, { timeoutMs: 60 })) {
        received.push(chunk);
      }
    } catch (error) {
      caught = error;
    }

    expect(received).toEqual([{ n: 1 }]);
    expect(caught).toBeInstanceOf(RpcClientError);
    expect((caught as RpcClientError).rpcCode).toBe(RPC_CODES.DeadlineExceeded);
    expect((caught as RpcClientError).code).toBe(RPC_ERROR_CODES.Timeout);
    expect((caught as RpcClientError).httpStatus).toBe(504);
    // 必须在超时时间附近中断，而不是等上游 5s 自然结束
    expect(performance.now() - startedAt).toBeLessThan(1_000);
    // 超时后服务端流被取消，上游迭代器随之释放
    await new Promise((resolve) => setTimeout(resolve, 30));
    expect(finalized).toBe(1);

    await server.close();
  });

  test("honors the client-level default timeoutMs on a stream call", async () => {
    const router = buildRouter(() => undefined);
    const server = createRpcServer({ router });
    const client = createTestRpcClient<typeof router>(server, { timeoutMs: 60 });

    let caught: unknown;
    try {
      for await (const _chunk of client.silent.stream()) {
        // 丢弃
      }
    } catch (error) {
      caught = error;
    }
    expect(caught).toBeInstanceOf(RpcClientError);
    expect((caught as RpcClientError).rpcCode).toBe(RPC_CODES.DeadlineExceeded);

    await server.close();
  });

  test("does not time out a stream that finishes within the deadline", async () => {
    const router = defineRpcRouter({
      quick: defineProcedure.stream(async function* () {
        yield { n: 1 };
        yield { n: 2 };
      }),
    });
    const server = createRpcServer({ router });
    const client = createTestRpcClient<typeof router>(server, { timeoutMs: 2_000 });

    const received: Array<{ n: number }> = [];
    for await (const chunk of client.quick.stream()) received.push(chunk);
    expect(received).toEqual([{ n: 1 }, { n: 2 }]);

    await server.close();
  });
});

describe("@sunx/rpc route names that match client method names", () => {
  test("procedures named query / mutation / stream dispatch correctly at every depth", async () => {
    const router = defineRpcRouter({
      query: defineProcedure.query(() => ({ ok: "top-level-query" })),
      ns: defineRpcRouter({
        query: defineProcedure.query(() => ({ ok: "nested-query" })),
        mutation: defineProcedure.mutation(() => ({ ok: "nested-mutation" })),
        stream: defineProcedure.stream(async function* () {
          yield { n: 1 };
        }),
        deep: defineRpcRouter({
          query: defineProcedure.query(() => ({ ok: "deep-query" })),
        }),
      }),
    });

    const server = createRpcServer({ router });
    expect(server.procedures).toEqual([
      "query",
      "ns.query",
      "ns.mutation",
      "ns.stream",
      "ns.deep.query",
    ]);

    // 客户端始终以「最后一次属性访问」判定方法种类，过程名取其前置路径，因此不存在歧义
    const client = createTestRpcClient<typeof router>(server);
    expect(await client.query.query()).toEqual({ ok: "top-level-query" });
    expect(await client.ns.query.query()).toEqual({ ok: "nested-query" });
    expect(await client.ns.mutation.mutation()).toEqual({ ok: "nested-mutation" });
    expect(await client.ns.deep.query.query()).toEqual({ ok: "deep-query" });

    const chunks: Array<{ n: number }> = [];
    for await (const chunk of client.ns.stream.stream()) chunks.push(chunk);
    expect(chunks).toEqual([{ n: 1 }]);

    // 服务端直调同样不受影响
    expect(await server.call("ns.query")).toEqual({ ok: "nested-query" });

    await server.close();
  });

  test("still rejects the genuinely reserved segments (then / toJSON / prototype chain)", () => {
    for (const reserved of ["then", "toJSON", "__proto__", "prototype", "constructor"]) {
      expect(() =>
        defineRpcRouter({
          [reserved]: defineProcedure.query(() => 1),
        } as unknown as RpcRouter["routes"]),
      ).toThrow();
    }
  });
});
