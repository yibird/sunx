import { describe, expect, it } from "bun:test";
import type { HttpContext, RouteInfo } from "@sunxjs/http";
import {
  computeRequestFingerprint,
  createIdempotencyMiddleware,
  createIdempotencyService,
  getIdempotencyContext,
  IDEMPOTENCY_METADATA_KEY,
  IdempotencyConfigurationError,
  IdempotencyStoreError,
  MemoryIdempotencyStore,
  RedisIdempotencyStore,
} from "../index.ts";
import {
  deserializeHttpResponse,
  getRawBodyBytes,
  serializeHttpResponse,
} from "../src/fingerprint.ts";
import { createFakeRedisClient } from "../src/testing/contracts.ts";

describe("@sunxjs/idempotency regressions", () => {
  it("computeRequestFingerprint streams >1 MiB bodies without prefix collisions or URL parsing", async () => {
    const size = 1024 * 1024 + 64;
    const bodyA = new Uint8Array(size);
    const bodyB = new Uint8Array(size);
    bodyA.fill(65);
    bodyB.fill(65);
    bodyB[size - 1] = 66; // only last byte differs beyond 1 MiB

    const makeCtx = (bytes: Uint8Array, query: string): HttpContext => {
      const req = new Request(`http://localhost/upload?${query}`, {
        method: "POST",
        headers: { "content-type": "application/octet-stream" },
        body: bytes,
      });
      return {
        req,
        method: "POST",
        path: "/upload",
        query: new URLSearchParams(query),
        headers: req.headers,
      } as unknown as HttpContext;
    };

    const ctxA = makeCtx(bodyA, "b=2&a=1");
    const ctxB = makeCtx(bodyB, "a=1&b=2");
    const fpA = await computeRequestFingerprint(ctxA, 1024);
    const fpB = await computeRequestFingerprint(ctxB, 1024);
    expect(fpA).not.toBe(fpB);
    expect(ctxA.req.bodyUsed).toBe(false);
    expect(ctxB.req.bodyUsed).toBe(false);
  });

  it("MemoryIdempotencyStore enforces maxBytes, stores raw Uint8Array without Base64, sweeps TTL, and protects processing locks", async () => {
    let now = 1000;
    const clock = { now: () => now };
    expect(() => new MemoryIdempotencyStore({ maxBytes: 0 })).toThrow(
      IdempotencyConfigurationError,
    );
    expect(() => new MemoryIdempotencyStore({ sweepIntervalMs: -1 })).toThrow(
      IdempotencyConfigurationError,
    );

    const store = new MemoryIdempotencyStore({ maxBytes: 2048, sweepIntervalMs: 0, clock });
    const rawResp = new Response(new Uint8Array([10, 20, 30, 40]), {
      status: 201,
      headers: { "content-type": "application/octet-stream" },
    });
    const ser = await serializeHttpResponse(rawResp, {
      maxResponseBytes: 1024,
      ignoredHeaders: new Set(),
      preferRawBytes: true,
    });
    expect(ser.tooLarge).toBe(false);
    if (!ser.tooLarge) {
      expect(ser.serialized.bodyBase64).toBe("");
      expect(getRawBodyBytes(ser.serialized)).toBeInstanceOf(Uint8Array);

      await store.acquire({ key: "raw:1", lockToken: "t1", lockTtlMs: 5_000 });
      await store.complete({
        key: "raw:1",
        lockToken: "t1",
        ttlMs: 10_000,
        value: ser.serialized,
      });
      const loaded = await store.get("raw:1");
      const restored = deserializeHttpResponse(loaded!.value as never, [
        ["Idempotency-Replayed", "true"],
      ]);
      expect(Array.from(new Uint8Array(await restored.arrayBuffer()))).toEqual([10, 20, 30, 40]);
      expect(store.usedBytes).toBeGreaterThan(0);
    }

    // processing 锁占用容量时绝不淘汰，写入超出 maxBytes 的新记录抛出 IdempotencyStoreError
    const tight = new MemoryIdempotencyStore({ maxBytes: 500, sweepIntervalMs: 0, clock });
    await tight.acquire({ key: "p1", lockToken: "t1", lockTtlMs: 5_000 });
    await tight.acquire({ key: "p2", lockToken: "t2", lockTtlMs: 5_000 });
    await expect(
      tight.acquire({ key: "p3-very-long-key".repeat(20), lockToken: "t3", lockTtlMs: 5_000 }),
    ).rejects.toBeInstanceOf(IdempotencyStoreError);
    expect((await tight.get("p1"))?.state).toBe("processing");
    expect((await tight.get("p2"))?.state).toBe("processing");

    // 定时 TTL 清理
    const sweeper = new MemoryIdempotencyStore({ sweepIntervalMs: 10, clock });
    await sweeper.acquire({ key: "ttl-1", lockToken: "t1", lockTtlMs: 50 });
    now += 100;
    await Bun.sleep(25);
    expect(sweeper.size).toBe(0);

    store.close();
    tight.close();
    sweeper.close();
  });

  it("IdempotencyMiddleware skips ctx.signal when onConflict is reject, uses ctx.get/set, and coalesces in-process wait callers", async () => {
    const service = createIdempotencyService({ pollIntervalMs: 5000 });
    const mw = createIdempotencyMiddleware(service, { onConflict: "reject" });
    const route = {
      method: "POST",
      path: "/orders",
      metadata: new Map([[IDEMPOTENCY_METADATA_KEY as symbol, Object.freeze({})]]),
    } as unknown as RouteInfo;

    let signalAccessed = false;
    const state = new Map<symbol, unknown>();
    const ctx = {
      req: new Request("http://localhost/orders", {
        method: "POST",
        headers: { "idempotency-key": "sig-1" },
      }),
      method: "POST",
      path: "/orders",
      query: new URLSearchParams(),
      headers: new Headers({ "idempotency-key": "sig-1" }),
      route,
      state,
      get: <T>(k: symbol) => state.get(k) as T | undefined,
      set: <T>(k: symbol, v: T) => state.set(k, v),
      get signal(): AbortSignal {
        signalAccessed = true;
        return new AbortController().signal;
      },
    } as unknown as HttpContext;

    const res = await mw.handle(ctx, async () => {
      expect(getIdempotencyContext(ctx)?.replayed).toBe(false);
      return Response.json({ ok: true }, { status: 201 });
    });
    expect(res.status).toBe(201);
    expect(signalAccessed).toBe(false);

    // 同进程 wait 合并：pollIntervalMs=5000ms，但前序请求在 15ms 后完成，等待方应立即唤醒返回！
    const started = performance.now();
    const p1 = service.execute({ key: "coalesce-1", onConflict: "wait" }, async () => {
      await Bun.sleep(15);
      return { value: 42 };
    });
    await Bun.sleep(2);
    const p2 = service.execute<{ value: number }>(
      { key: "coalesce-1", onConflict: "wait" },
      async () => {
        throw new Error("should not execute");
      },
    );
    const [r1, r2] = await Promise.all([p1, p2]);
    const elapsed = performance.now() - started;
    expect(r1).toEqual({ value: { value: 42 }, replayed: false, key: "coalesce-1" });
    expect(r2).toEqual({ value: { value: 42 }, replayed: true, key: "coalesce-1" });
    expect(elapsed).toBeLessThan(1000);

    await service.close();
  });

  it("RedisIdempotencyStore uses EVALSHA after initial EVAL and falls back to EVAL on NOSCRIPT", async () => {
    const client = createFakeRedisClient({ mode: "bun" });
    const store = new RedisIdempotencyStore({ client });

    await store.acquire({ key: "k1", lockToken: "t1", lockTtlMs: 5_000 });
    expect(client.commands.at(-1)?.command).toBe("EVAL");

    await store.acquire({ key: "k2", lockToken: "t2", lockTtlMs: 5_000 });
    expect(client.commands.at(-1)?.command).toBe("EVALSHA");

    // 模拟 Redis SCRIPT FLUSH：下次 EVALSHA 抛 NOSCRIPT，应自动回退 EVAL 并在之后重新使用 EVALSHA。
    await client.send!("SCRIPT", ["FLUSH"]);
    await store.acquire({ key: "k3", lockToken: "t3", lockTtlMs: 5_000 });
    expect(client.commands.at(-2)?.command).toBe("EVALSHA");
    expect(client.commands.at(-1)?.command).toBe("EVAL");

    await store.acquire({ key: "k4", lockToken: "t4", lockTtlMs: 5_000 });
    expect(client.commands.at(-1)?.command).toBe("EVALSHA");

    await store.close();
  });
});
