import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, expect, test } from "bun:test";
import { Injectable, Module } from "@sunxjs/core";
import {
  Controller,
  Get,
  HttpDefinitionError,
  HttpFactory,
  HttpModule,
  type HttpContext,
} from "@sunxjs/http";
import { cache, httpCache, MemoryResponseCacheStore, SqliteResponseCacheStore } from "../index.ts";

describe("@sunxjs/http-cache", () => {
  test("preserves zero-Promise synchronous fast path on non-GET/HEAD requests, fresh HITs, STALE responses, and 304 Not Modified", async () => {
    let now = 1_000_000;
    const store = new MemoryResponseCacheStore(16);
    const mw = cache({ store, ttl: 10_000, swr: 20_000, now: () => now });
    expect(mw.sync).toBe(true);
    expect(httpCache).toBe(cache);

    // 1. POST bypasses synchronously without Promise
    const postCtx = {
      method: "POST",
      request: new Request("http://localhost/items", { method: "POST" }),
      headers: new Headers(),
    } as unknown as HttpContext;
    const postOut = mw.handle(postCtx, (() => new Response("created", { status: 201 })) as never);
    expect(postOut instanceof Response).toBe(true);
    expect(postOut instanceof Promise).toBe(false);

    // 2. Prime cache via GET miss
    const getReq = new Request("http://localhost/items?page=1");
    const missCtx = {
      method: "GET",
      request: getReq,
      headers: getReq.headers,
    } as unknown as HttpContext;
    const missRes = await mw.handle(missCtx, () =>
      Promise.resolve(
        new Response(JSON.stringify({ items: [1, 2, 3] }), {
          status: 200,
          headers: { "content-type": "application/json" },
        }),
      ),
    );
    expect(missRes.status).toBe(200);
    expect(missRes.headers.get("x-cache")).toBe("MISS");
    const etag = missRes.headers.get("etag");
    expect(etag?.startsWith('W/"')).toBe(true);

    // 3. Fresh HIT returns synchronously (not a Promise!)
    now += 3_000;
    const hitOut = mw.handle(missCtx, (() => {
      throw new Error("should not hit upstream");
    }) as never);
    expect(hitOut instanceof Response).toBe(true);
    expect(hitOut instanceof Promise).toBe(false);
    expect((hitOut as Response).headers.get("x-cache")).toBe("HIT");
    expect((hitOut as Response).headers.get("age")).toBe("3");

    // 4. Conditional If-None-Match returns 304 synchronously
    const inmReq = new Request("http://localhost/items?page=1", {
      headers: { "if-none-match": etag! },
    });
    const inmCtx = {
      method: "GET",
      request: inmReq,
      headers: inmReq.headers,
    } as unknown as HttpContext;
    const res304 = mw.handle(inmCtx, (() => {
      throw new Error("should not hit upstream");
    }) as never);
    expect(res304 instanceof Response).toBe(true);
    expect(res304 instanceof Promise).toBe(false);
    expect((res304 as Response).status).toBe(304);
    expect((res304 as Response).headers.get("etag")).toBe(etag);
    expect((res304 as Response).headers.get("x-cache")).toBe("HIT");
  });

  test("serves stale-while-revalidate immediately, deduplicates background refresh, and preserves request DI scope until background finishes", async () => {
    let now = 5_000_000;
    let version = 0;
    let releaseRefresh: (() => void) | undefined;

    @Injectable()
    class RequestScopedTag {
      disposed = false;
      dispose() {
        this.disposed = true;
      }
    }

    @Controller("/catalog")
    class CatalogController {
      @Get("/products")
      async list(ctx: HttpContext) {
        const tag = await ctx.scope.resolve(RequestScopedTag);
        if (tag.disposed) {
          throw new Error("Scope was prematurely disposed before background SWR finished!");
        }
        if (version >= 1 && releaseRefresh === undefined) {
          await new Promise<void>((resolve) => {
            releaseRefresh = resolve;
          });
          if (tag.disposed) {
            throw new Error("Scope disposed mid-revalidation!");
          }
        }
        version++;
        return { version };
      }
    }

    @Module({
      imports: [
        HttpModule.forRoot({
          controllers: [CatalogController],
          middleware: [cache({ ttl: 5_000, swr: 15_000, now: () => now })],
        }),
      ],
      providers: [
        { provide: RequestScopedTag, useClass: RequestScopedTag, scope: "scoped" },
        CatalogController,
      ],
    })
    class AppModule {}

    const app = await HttpFactory.create(AppModule, { logger: false });
    try {
      // 1. Cold MISS -> version 1
      const r1 = await app.inject("/catalog/products");
      expect(r1.status).toBe(200);
      expect(r1.headers.get("x-cache")).toBe("MISS");
      expect(await r1.json()).toEqual({ version: 1 });
      const etagV1 = r1.headers.get("etag")!;

      // 2. Advance into SWR window (ttl=5s < 8s < ttl+swr=20s)
      now += 8_000;
      const stale1 = await app.inject("/catalog/products");
      expect(stale1.status).toBe(200);
      expect(stale1.headers.get("x-cache")).toBe("STALE");
      expect(await stale1.json()).toEqual({ version: 1 });

      // 3. Another concurrent request during background refresh also gets STALE (304 with If-None-Match) without triggering a 2nd upstream call
      const stale304 = await app.inject({
        method: "GET",
        path: "/catalog/products",
        headers: { "if-none-match": etagV1 },
      });
      expect(stale304.status).toBe(304);
      expect(stale304.headers.get("x-cache")).toBe("STALE");

      // Wait a microtask if needed and release the single background revalidation
      for (let i = 0; i < 10 && !releaseRefresh; i++) {
        await Bun.sleep(2);
      }
      expect(typeof releaseRefresh).toBe("function");
      releaseRefresh!();
      await Bun.sleep(10);

      // 4. Subsequent request immediately hits the refreshed version 2!
      expect(version).toBe(2);
      const fresh2 = await app.inject("/catalog/products");
      expect(fresh2.status).toBe(200);
      expect(fresh2.headers.get("x-cache")).toBe("HIT");
      expect(await fresh2.json()).toEqual({ version: 2 });
      expect(fresh2.headers.get("etag")).not.toBe(etagV1);
    } finally {
      await app.close();
    }
  });

  test("enforces single-flight stampede protection on cold misses and isolates private/Authorization/Set-Cookie/oversized responses", async () => {
    let upstreamHits = 0;
    let privateHits = 0;

    @Controller("/api")
    class StampedeController {
      @Get("/report")
      async report() {
        upstreamHits++;
        await Bun.sleep(15);
        return { generated: upstreamHits, payload: "ok".repeat(32) };
      }

      @Get("/me")
      me(ctx: HttpContext) {
        privateHits++;
        ctx.cookies.set("sid", `u-${privateHits}`);
        return { user: privateHits };
      }

      @Get("/large")
      large() {
        return new Response("X".repeat(2048), {
          status: 200,
          headers: { "content-type": "text/plain" },
        });
      }
    }

    @Module({
      imports: [
        HttpModule.forRoot({
          controllers: [StampedeController],
          middleware: [cache({ ttl: 30_000, swr: 30_000, maxBytes: 512 })],
        }),
      ],
      providers: [StampedeController],
    })
    class AppModule {}

    const app = await HttpFactory.create(AppModule, { logger: false });
    try {
      // 1. Fire 20 concurrent requests at cold /api/report -> upstream executes ONCE
      const responses = await Promise.all(
        Array.from({ length: 20 }, () => app.inject("/api/report")),
      );
      expect(upstreamHits).toBe(1);
      const bodies = await Promise.all(responses.map((r) => r.json()));
      for (const b of bodies) {
        expect(b).toEqual({ generated: 1, payload: "ok".repeat(32) });
      }
      const cacheStatuses = responses.map((r) => r.headers.get("x-cache"));
      expect(cacheStatuses.filter((s) => s === "MISS").length).toBe(1);
      expect(cacheStatuses.filter((s) => s === "HIT").length).toBe(19);

      // HEAD hits the same cached GET entry with empty body and matching ETag/Content-Length
      const headRes = await app.inject({ method: "HEAD", path: "/api/report" });
      expect(headRes.status).toBe(200);
      expect(headRes.headers.get("x-cache")).toBe("HIT");
      expect(await headRes.text()).toBe("");
      expect(upstreamHits).toBe(1);

      // Authorization requests bypass shared cache by default
      const authRes = await app.inject({
        method: "GET",
        path: "/api/report",
        headers: { authorization: "Bearer secret-token" },
      });
      expect(authRes.headers.get("x-cache")).toBe("BYPASS");
      expect(upstreamHits).toBe(2);

      // Set-Cookie responses are never shared across concurrent callers
      const [me1, me2] = await Promise.all([app.inject("/api/me"), app.inject("/api/me")]);
      expect(me1.headers.get("x-cache")).toBe("BYPASS");
      expect(me2.headers.get("x-cache")).toBe("BYPASS");
      expect(privateHits).toBe(2);

      // Oversized responses (> maxBytes=512) stream through intact without truncation or caching
      const largeRes = await app.inject("/api/large");
      expect(largeRes.status).toBe(200);
      expect(largeRes.headers.get("x-cache")).toBe("BYPASS");
      expect((await largeRes.text()).length).toBe(2048);
    } finally {
      await app.close();
    }
  });

  test("persists cached responses across restarts in SqliteResponseCacheStore and validates options eagerly", async () => {
    const dir = mkdtempSync(join(tmpdir(), "sunx-http-cache-sqlite-"));
    const dbPath = join(dir, "nested", "cache.sqlite");
    let now = 2_000_000;

    try {
      // Instance 1 writes to SQLite file
      const store1 = new SqliteResponseCacheStore({ path: dbPath, maxEntries: 2 });
      const mw1 = cache({ store: store1, ttl: 30_000, swr: 60_000, now: () => now });

      const reqA = new Request("http://localhost/persisted/a");
      const resA = await mw1.handle(
        { method: "GET", request: reqA, headers: reqA.headers } as unknown as HttpContext,
        () =>
          Promise.resolve(
            new Response('{"persisted":"A"}', {
              status: 200,
              headers: { "content-type": "application/json" },
            }),
          ),
      );
      expect(resA.headers.get("x-cache")).toBe("MISS");
      const etagA = resA.headers.get("etag")!;

      // Test maxEntries=2 eviction on SQLite store (insert B and C -> A evicted)
      for (const slug of ["b", "c"]) {
        now += 100;
        const req = new Request(`http://localhost/persisted/${slug}`);
        await mw1.handle(
          { method: "GET", request: req, headers: req.headers } as unknown as HttpContext,
          () => Promise.resolve(new Response(`{"slug":"${slug}"}`, { status: 200 })),
        );
      }
      expect(store1.size).toBe(2);
      expect(store1.get("/persisted/a")).toBeUndefined();
      expect(etagA.startsWith('W/"')).toBe(true);
      store1.close();

      // Instance 2 reopens the same SQLite file after "restart" and hits /persisted/c synchronously!
      const store2 = new SqliteResponseCacheStore({ path: dbPath, maxEntries: 2 });
      const mw2 = cache({ store: store2, ttl: 30_000, swr: 60_000, now: () => now });
      const reqC = new Request("http://localhost/persisted/c");
      const hitC = mw2.handle(
        { method: "GET", request: reqC, headers: reqC.headers } as unknown as HttpContext,
        (() => {
          throw new Error("should hit persisted SQLite store without upstream call");
        }) as never,
      );
      expect(hitC instanceof Response).toBe(true);
      expect(hitC instanceof Promise).toBe(false);
      expect((hitC as Response).headers.get("x-cache")).toBe("HIT");
      expect(await (hitC as Response).text()).toBe('{"slug":"c"}');
      store2.close();
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }

    // Startup validation checks
    expect(() => cache({ ttl: -1 })).toThrow(HttpDefinitionError);
    expect(() => cache({ swr: -1 })).toThrow(HttpDefinitionError);
    expect(() => cache({ maxBytes: 0 })).toThrow(HttpDefinitionError);
    expect(() => cache({ store: new MemoryResponseCacheStore(), sqlite: ":memory:" })).toThrow(
      HttpDefinitionError,
    );
    expect(() => new SqliteResponseCacheStore({ tableName: "bad-table;DROP" })).toThrow(
      HttpDefinitionError,
    );
    expect(() => cache({ unknownKey: true } as never)).toThrow(HttpDefinitionError);
  });

  test("M04: MemoryResponseCacheStore and cache() enforce optional maxTotalBytes budget with LRU, replacement, expiration, and oversized handling", async () => {
    const makeEntry = (size: number, storedAt: number, staleUntil: number) => ({
      status: 200,
      statusText: "OK",
      headers: [["content-type", "text/plain"]] as Array<[string, string]>,
      body: new Uint8Array(size),
      etag: `W/"${size}-${storedAt}"`,
      storedAt,
      freshUntil: storedAt + 10_000,
      staleUntil,
    });

    // 1. Validation
    expect(() => new MemoryResponseCacheStore({ maxTotalBytes: 0 })).toThrow(HttpDefinitionError);
    expect(() => new MemoryResponseCacheStore({ maxTotalBytes: -5 })).toThrow(HttpDefinitionError);
    expect(() => new MemoryResponseCacheStore({ maxTotalBytes: 1.5 })).toThrow(HttpDefinitionError);
    expect(() => cache({ maxTotalBytes: 0 })).toThrow(HttpDefinitionError);

    // 2. LRU eviction by total byte budget
    const store = new MemoryResponseCacheStore({ maxEntries: 10, maxTotalBytes: 100 });
    store.set("/a", makeEntry(40, 1_000, 50_000));
    store.set("/b", makeEntry(40, 1_000, 50_000));
    expect(store.usedBytes).toBe(80);

    // Touch /a so /b becomes LRU
    expect(store.get("/a")).toBeDefined();

    // Insert /c (40B): 80 + 40 > 100 -> evicts /b (40B), keeps /a + /c = 80B
    store.set("/c", makeEntry(40, 1_000, 50_000));
    expect(store.get("/b")).toBeUndefined();
    expect(store.get("/a")).toBeDefined();
    expect(store.get("/c")).toBeDefined();
    expect(store.usedBytes).toBe(80);

    // 3. Replacement updates usedBytes accurately (shrink and grow)
    store.set("/a", makeEntry(10, 1_000, 50_000));
    expect(store.usedBytes).toBe(50);
    store.set("/a", makeEntry(80, 1_000, 50_000)); // 50 - 10 + 80 = 120 > 100 -> evicts /c
    expect(store.get("/c")).toBeUndefined();
    expect(store.get("/a")?.body.byteLength).toBe(80);
    expect(store.usedBytes).toBe(80);

    // 4. Expired entries are reclaimed before evicting live entries
    store.clear();
    expect(store.usedBytes).toBe(0);
    store.set("/live", makeEntry(50, 1_000, 50_000));
    store.set("/expiring", makeEntry(50, 1_000, 2_000));
    expect(store.usedBytes).toBe(100);
    // At storedAt = 3_000, /expiring is staleUntil <= 3_000; inserting /new (40B) must drop /expiring and keep /live!
    store.set("/new", makeEntry(40, 3_000, 50_000));
    expect(store.get("/live")).toBeDefined();
    expect(store.get("/expiring")).toBeUndefined();
    expect(store.get("/new")).toBeDefined();
    expect(store.usedBytes).toBe(90);

    // 5. Oversized entry (> maxTotalBytes): not cached, does not evict other live entries,
    //    and removes stale value if replacing an existing key.
    store.set("/huge", makeEntry(150, 3_000, 50_000));
    expect(store.get("/huge")).toBeUndefined();
    expect(store.get("/live")).toBeDefined();
    expect(store.get("/new")).toBeDefined();
    expect(store.usedBytes).toBe(90);

    store.set("/new", makeEntry(150, 3_000, 50_000));
    expect(store.get("/new")).toBeUndefined();
    expect(store.get("/live")).toBeDefined();
    expect(store.usedBytes).toBe(50);

    // 6. delete / prune / close keep usedBytes exact
    store.set("/tmp", makeEntry(20, 3_000, 4_000));
    expect(store.usedBytes).toBe(70);
    store.prune(5_000);
    expect(store.usedBytes).toBe(50);
    expect(store.delete("/live")).toBe(true);
    expect(store.usedBytes).toBe(0);

    // 7. Middleware integration: cache({ maxTotalBytes }) bypasses oversized responses without evicting live ones
    const mw = cache({ maxTotalBytes: 20, ttl: 10_000, swr: 0 });
    const reqSmall = new Request("http://localhost/small");
    const smallMiss = await mw.handle(
      { method: "GET", request: reqSmall, headers: reqSmall.headers } as unknown as HttpContext,
      () => Promise.resolve(new Response("1234567890", { status: 200 })),
    );
    expect(smallMiss.headers.get("x-cache")).toBe("MISS");

    const reqBig = new Request("http://localhost/big");
    const bigBypass = await mw.handle(
      { method: "GET", request: reqBig, headers: reqBig.headers } as unknown as HttpContext,
      () => Promise.resolve(new Response("x".repeat(30), { status: 200 })),
    );
    expect(bigBypass.headers.get("x-cache")).toBe("BYPASS");
    expect(await bigBypass.text()).toBe("x".repeat(30));

    // /small must still be a synchronous HIT
    const smallHit = mw.handle(
      { method: "GET", request: reqSmall, headers: reqSmall.headers } as unknown as HttpContext,
      (() => {
        throw new Error("should hit cache");
      }) as never,
    );
    expect(smallHit instanceof Response).toBe(true);
    expect((smallHit as Response).headers.get("x-cache")).toBe("HIT");

    // 8. Custom MemoryResponseCacheStore with maxTotalBytes applies its budget to reading & BYPASS too
    const customStore = new MemoryResponseCacheStore({ maxEntries: 10, maxTotalBytes: 20 });
    expect(customStore.maxTotalBytes).toBe(20);
    const customMw = cache({ store: customStore, ttl: 10_000, swr: 0 });
    const reqCustomSmall = new Request("http://localhost/custom-small");
    const customSmallRes = await customMw.handle(
      {
        method: "GET",
        request: reqCustomSmall,
        headers: reqCustomSmall.headers,
      } as unknown as HttpContext,
      () => Promise.resolve(new Response("1234567890", { status: 200 })),
    );
    expect(customSmallRes.headers.get("x-cache")).toBe("MISS");
    expect(customStore.usedBytes).toBe(10);

    // Oversized (> 20B) streaming response with custom MemoryResponseCacheStore must BYPASS & keep /custom-small live
    const reqCustomBig = new Request("http://localhost/custom-big");
    const customBigRes = await customMw.handle(
      {
        method: "GET",
        request: reqCustomBig,
        headers: reqCustomBig.headers,
      } as unknown as HttpContext,
      () =>
        Promise.resolve(
          new Response(
            new ReadableStream<Uint8Array>({
              start(controller) {
                controller.enqueue(new TextEncoder().encode("0123456789"));
                controller.enqueue(new TextEncoder().encode("abcdefghijk")); // 21 bytes > 20
                controller.close();
              },
            }),
            { status: 200 },
          ),
        ),
    );
    expect(customBigRes.headers.get("x-cache")).toBe("BYPASS");
    expect(await customBigRes.text()).toBe("0123456789abcdefghijk");
    expect(customStore.usedBytes).toBe(10);
    expect(customStore.get("/custom-small")).toBeDefined();
  });
});
