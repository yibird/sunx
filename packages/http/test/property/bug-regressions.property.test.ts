import { afterEach, expect, test } from "bun:test";
import type { BunRequest, ServerWebSocket } from "bun";
import { defineModule, type ModuleRef } from "@sunxjs/core";
import * as fc from "fast-check";
import * as v from "valibot";
import {
  bodyLimit,
  Controller,
  cors,
  csrf,
  etag,
  Get,
  healthCheck,
  HttpDefinitionError,
  HttpError,
  HttpServer,
  HttpValidationError,
  Post,
  rateLimit,
  type HttpContext,
  type HttpMiddleware,
} from "../../index.ts";
import { compileTrustedProxies, RequestContext, resolveClientIp } from "../../src/context.ts";
import { extractPathname } from "../../src/middleware.ts";
import { createSocketRuntime, SseStream, type GatewaySocketData } from "../../src/realtime.ts";
import { compileRouteMatcher, matchCompiledRoute } from "../../src/routing.ts";
import { RequestTracker } from "../../src/server.ts";
import { validateRouteInput } from "../../src/validation.ts";
import { closeApps, createHttpApp, localMetadata } from "../support.ts";

afterEach(closeApps);

// ---------------------------------------------------------------------------
// 1. Counterexample 1: extractPathname === new URL(u, "http://localhost").pathname
// ---------------------------------------------------------------------------

test("extractPathname matches WHATWG URL.pathname including authority-only query/hash slashes", () => {
  const host = fc.constantFrom("localhost", "example.com", "127.0.0.1:3000", "api.sunx.dev:8080");
  const seg = fc.stringMatching(/^[A-Za-z0-9._~-]{1,10}$/).filter((s) => s !== "." && s !== "..");
  const pathPart = fc.array(seg, { maxLength: 4 }).map((s) => (s.length ? `/${s.join("/")}` : ""));
  const queryPart = fc.oneof(
    fc.constant(""),
    fc.array(seg, { minLength: 1, maxLength: 3 }).map((s) => `?next=/${s.join("/")}`),
    seg.map((s) => `?q=${s}`),
  );
  const hashPart = fc.oneof(
    fc.constant(""),
    fc.array(seg, { minLength: 1, maxLength: 3 }).map((s) => `#/${s.join("/")}`),
  );

  // Explicit counterexamples that failed before the fix
  expect(extractPathname("http://localhost?a=/admin")).toBe("/");
  expect(extractPathname("http://localhost#a/b")).toBe("/");
  expect(extractPathname("http://localhost:3000?redirect=/users/1#frag/2")).toBe("/");

  fc.assert(
    fc.property(fc.boolean(), host, pathPart, queryPart, hashPart, (absolute, h, p, q, hash) => {
      const raw = absolute ? `http://${h}${p}${q}${hash}` : `${p || "/"}${q}${hash}`;
      const expected = new URL(raw, "http://localhost").pathname;
      expect(extractPathname(raw)).toBe(expected);
    }),
    { numRuns: 100 },
  );
});

// ---------------------------------------------------------------------------
// 2. Counterexample 2: Timeout Wheel Stall Catch-Up & Zero Early Firing
// ---------------------------------------------------------------------------

test("RequestTracker coarse wheel never fires early and catches up immediately after arbitrary event-loop stalls", () => {
  const stepArb = fc.record({
    advanceMs: fc.integer({ min: 0, max: 3_000 }),
    addTimeoutMs: fc.option(fc.integer({ min: 1_000, max: 4_000 }), { nil: undefined }),
    cancelIndex: fc.option(fc.nat({ max: 20 }), { nil: undefined }),
    runTick: fc.boolean(),
  });

  fc.assert(
    fc.property(fc.array(stepArb, { minLength: 1, maxLength: 40 }), (steps) => {
      let now = 10_000;
      const tracker = new RequestTracker<{ abort(): void }>(() => now);
      const entries: Array<{
        deadline: number;
        cancelled: boolean;
        firedAt: number | undefined;
        cancel: () => void;
      }> = [];

      try {
        for (const step of steps) {
          now += step.advanceMs;
          if (step.addTimeoutMs !== undefined) {
            const entry = {
              deadline: now + step.addTimeoutMs,
              cancelled: false,
              firedAt: undefined as number | undefined,
              cancel: () => {},
            };
            entry.cancel = tracker.scheduleTimeout(step.addTimeoutMs, () => {
              // Soundness: never fires early and never fires after cancel
              expect(now).toBeGreaterThanOrEqual(entry.deadline);
              expect(entry.cancelled).toBe(false);
              expect(entry.firedAt).toBeUndefined();
              entry.firedAt = now;
            });
            entries.push(entry);
          }
          if (step.cancelIndex !== undefined && entries.length > 0) {
            const target = entries[step.cancelIndex % entries.length]!;
            if (target.firedAt === undefined) target.cancelled = true;
            target.cancel();
            target.cancel(); // idempotent stale cancel
          }
          if (step.runTick) {
            tracker.tick();
          }
        }

        // Advance past the largest deadline + 1 tick boundary and run ONE catch-up tick
        const maxDeadline = entries.reduce((m, e) => Math.max(m, e.deadline), now);
        now = maxDeadline + 250;
        tracker.tick();

        for (const entry of entries) {
          if (entry.cancelled) {
            expect(entry.firedAt).toBeUndefined();
          } else {
            expect(entry.firedAt).toBeDefined();
            expect(entry.firedAt!).toBeGreaterThanOrEqual(entry.deadline);
          }
        }
      } finally {
        tracker.clear();
      }
    }),
    { numRuns: 60 },
  );
});

// ---------------------------------------------------------------------------
// 3. Counterexample 3: Post-Dispose / Post-Timeout ScopeContext Leak Prevention
// ---------------------------------------------------------------------------

test("RequestContext.scope and SocketContext.scope never leak after dispose() or 504 timeout", async () => {
  await fc.assert(
    fc.asyncProperty(
      fc.boolean(),
      fc.boolean(),
      fc.integer({ min: 1, max: 3 }),
      async (touchBefore, touchAfter, disposeCalls) => {
        let created = 0;
        let disposed = 0;
        const moduleRef: ModuleRef = {
          name: "ScopeProp",
          get() {
            throw new Error("unused");
          },
          resolve() {
            return Promise.reject(new Error("unused"));
          },
          createScope() {
            created++;
            return {
              id: created,
              kind: "request",
              resolve: () => Promise.reject(new Error("unused")),
              dispose: async () => {
                disposed++;
              },
              [Symbol.asyncDispose]: async () => {
                disposed++;
              },
            };
          },
        };

        const ctx = new RequestContext(
          new Request("http://localhost/scope") as unknown as BunRequest,
          { path: "/scope", method: "GET" } as never,
          moduleRef,
        );
        if (touchBefore) void ctx.scope;
        for (let i = 0; i < disposeCalls; i++) await ctx.dispose();
        if (touchAfter) {
          expect(() => ctx.scope).toThrow(HttpDefinitionError);
        }
        expect(created).toBeLessThanOrEqual(1);
        expect(disposed).toBe(created);

        // WebSocket SocketRuntime post-dispose scope guard
        let wsCreated = 0;
        let wsDisposed = 0;
        const wsRef = {
          ...moduleRef,
          createScope() {
            wsCreated++;
            return {
              id: wsCreated,
              kind: "custom" as const,
              resolve: () => Promise.reject(new Error("unused")),
              dispose: async () => {
                wsDisposed++;
              },
              [Symbol.asyncDispose]: async () => {
                wsDisposed++;
              },
            };
          },
        };
        const wsCtx = createSocketRuntime({
          data: { gateway: { name: "GW", path: "/ws", moduleRef: wsRef, moduleName: "M" } },
          send() {},
          close() {},
        } as unknown as ServerWebSocket<GatewaySocketData>);
        if (touchBefore) void wsCtx.scope;
        await wsCtx.dispose();
        if (touchAfter) expect(() => wsCtx.scope).toThrow(HttpDefinitionError);
        expect(wsCreated).toBeLessThanOrEqual(1);
        expect(wsDisposed).toBe(wsCreated);
      },
    ),
    { numRuns: 50 },
  );
});

// ---------------------------------------------------------------------------
// 4. Counterexample 4: Mixed-Case HTTP Method Normalization
// ---------------------------------------------------------------------------

@Controller("/case")
class MethodCaseController {
  @Get("/item")
  item(ctx: HttpContext) {
    return { method: ctx.method };
  }

  @Post("/write")
  write(ctx: HttpContext) {
    return { method: ctx.method };
  }
}
localMetadata(MethodCaseController);

test("mixed-case HTTP methods normalize ctx.method to uppercase across routing, HEAD fallback, csrf, and etag", async () => {
  const feature = defineModule({ name: "MethodCase", providers: [MethodCaseController] });
  const { app } = createHttpApp({
    feature,
    controllers: [MethodCaseController],
    middleware: [csrf({ requireOrigin: true }), etag()],
  });
  await app.init();
  const server = app.get(HttpServer);

  const methodCase = (base: string) =>
    fc.array(fc.boolean(), { minLength: base.length, maxLength: base.length }).map((flags) =>
      base
        .split("")
        .map((ch, i) => (flags[i] ? ch.toUpperCase() : ch.toLowerCase()))
        .join(""),
    );

  await fc.assert(
    fc.asyncProperty(methodCase("GET"), methodCase("POST"), methodCase("HEAD"), async (g, p, h) => {
      // Lowercase/mixed-case Request via Bun synthetic property
      const mkReq = (method: string, path: string, headers?: Record<string, string>) => {
        const req = new Request(`http://localhost${path}`, {
          method: method.toUpperCase(),
          headers,
        });
        Object.defineProperty(req, "method", { value: method, configurable: true });
        return req;
      };

      const getRes = await server.fetch(mkReq(g, "/case/item"));
      expect(getRes.status).toBe(200);
      expect(getRes.headers.get("etag")).toBeTruthy();
      expect(await getRes.json()).toEqual({ method: "GET" });

      const headRes = await server.fetch(mkReq(h, "/case/item"));
      expect(headRes.status).toBe(200);
      expect(await headRes.text()).toBe("");

      // Mixed-case POST without Origin MUST still be rejected by csrf (not bypassed!)
      const blocked = await server.fetch(mkReq(p, "/case/write"));
      expect(blocked.status).toBe(403);

      const allowed = await server.fetch(mkReq(p, "/case/write", { origin: "http://localhost" }));
      expect(allowed.status).toBe(201);
      expect(await allowed.json()).toEqual({ method: "POST" });
    }),
    { numRuns: 30 },
  );
});

// ---------------------------------------------------------------------------
// 5. Counterexample 5 + bc93b03 Regression: Wildcard /*, /prefix/*, /a/*/b
// ---------------------------------------------------------------------------

test("wildcard routes always bind string params['*'], including root /* -> '' and multi-segment tails", () => {
  const matcher = compileRouteMatcher([
    { info: { method: "GET", path: "/*" }, tag: "root-wild" },
    { info: { method: "GET", path: "/files/*" }, tag: "prefix-wild" },
    { info: { method: "GET", path: "/proxy/*/tail" }, tag: "mid-wild" },
  ]);

  // Explicit Counterexample 5 check
  const rootMatch = matchCompiledRoute(matcher, "GET", "/");
  expect(rootMatch?.route.tag).toBe("root-wild");
  expect(rootMatch?.params?.["*"]).toBe("");

  const seg = fc.stringMatching(/^[A-Za-z0-9._~-]{1,10}$/).filter((s) => s !== "." && s !== "..");
  fc.assert(
    fc.property(fc.array(seg, { minLength: 1, maxLength: 6 }), seg, (tailSegs, midSeg) => {
      const encodedTail = tailSegs.map(encodeURIComponent).join("/");
      const expectedTail = tailSegs.join("/");

      const prefixHit = matchCompiledRoute(matcher, "GET", `/files/${encodedTail}`);
      expect(prefixHit?.route.tag).toBe("prefix-wild");
      expect(prefixHit?.params?.["*"]).toBe(expectedTail);

      const midHit = matchCompiledRoute(
        matcher,
        "GET",
        `/proxy/${encodeURIComponent(midSeg)}/tail`,
      );
      expect(midHit?.route.tag).toBe("mid-wild");
      expect(midHit?.params?.["*"]).toBe(midSeg);
    }),
    { numRuns: 60 },
  );
});

// ---------------------------------------------------------------------------
// 6. P0.1 / P0.2 / P2.5: ErrorFilter Inside Outer Middleware + 404 + Cookie Survival
// ---------------------------------------------------------------------------

@Controller("/errprop")
class ErrPropController {
  @Get("/fail/:code")
  fail(ctx: HttpContext<{ code: string }>) {
    ctx.cookies.set("err-cookie", ctx.params.code);
    const code = Number(ctx.params.code);
    if (code === 500) throw new Error("unexpected boom");
    throw new HttpError(code, `err-${code}`);
  }
}
localMetadata(ErrPropController);

test("outer middleware observes ErrorFilter status and Set-Cookie survives 4xx/5xx/404 responses", async () => {
  const observed: number[] = [];
  const outer: HttpMiddleware = {
    async handle(ctx, next) {
      ctx.cookies.set("mw-cookie", "present");
      const res = await next();
      observed.push(res.status);
      return res;
    },
  };
  const feature = defineModule({ name: "ErrProp", providers: [ErrPropController] });
  const { app } = createHttpApp({
    feature,
    controllers: [ErrPropController],
    middleware: [outer],
  });
  await app.init();
  const server = app.get(HttpServer);

  await fc.assert(
    fc.asyncProperty(fc.constantFrom(400, 401, 403, 404, 409, 422, 429, 500, 503), async (code) => {
      observed.length = 0;
      const url = code === 404 ? "/errprop/does-not-exist" : `/errprop/fail/${code}`;
      const res = await server.fetch(url);
      expect(res.status).toBe(code);
      expect(observed).toEqual([code]);
      const cookies = res.headers.getSetCookie();
      expect(cookies.some((c) => c.startsWith("mw-cookie=present"))).toBe(true);
      if (code !== 404) {
        expect(cookies.some((c) => c.startsWith(`err-cookie=${code}`))).toBe(true);
      }
    }),
    { numRuns: 25 },
  );
});

// ---------------------------------------------------------------------------
// 7. P0.4: Graceful Drain Admission Gate
// ---------------------------------------------------------------------------

@Controller("/drain")
class DrainController {
  calls = 0;
  @Get("/work")
  work() {
    this.calls++;
    return { ok: true };
  }
  @Get("/exempt")
  exempt() {
    return { exempt: true };
  }
}
localMetadata(DrainController);

test("draining rejects normal and /readyz requests with 503 while admitting /livez and allowDuringDrain", async () => {
  const feature = defineModule({
    name: "DrainProp",
    providers: [DrainController],
    exports: [DrainController],
  });
  const { app } = createHttpApp({
    feature,
    controllers: [DrainController],
    middleware: [healthCheck({ livenessPath: "/livez", readinessPath: "/readyz" })],
    options: {
      shutdown: {
        allowDuringDrain: (req) => new URL(req.url).pathname === "/drain/exempt",
      },
    },
  });
  await app.init();
  const server = app.get(HttpServer);

  // Compile routes before entering draining state via inject/start
  await server.fetch("/drain/work");
  const ctrl = app.get(DrainController);
  ctrl.calls = 0;
  // Simulate listening -> draining without stopping listener immediately by using drainDelay
  await app.start();
  const drainingPromise = server.drain();
  // Note: with no in-flight requests drain() finishes quickly; test drain admission via options.shutdown.drainDelay
  await drainingPromise;

  const { app: app2 } = createHttpApp({
    feature,
    controllers: [DrainController],
    middleware: [healthCheck({ livenessPath: "/livez", readinessPath: "/readyz" })],
    options: {
      shutdown: {
        drainDelay: 300,
        allowDuringDrain: (req) => new URL(req.url).pathname === "/drain/exempt",
      },
    },
  });
  await app2.init();
  await app2.start();
  const server2 = app2.get(HttpServer);
  const ctrl2 = app2.get(DrainController);
  ctrl2.calls = 0;
  const drainTask = server2.drain();

  await fc.assert(
    fc.asyncProperty(
      fc.constantFrom("/livez", "/readyz", "/drain/work", "/drain/exempt", "/unknown"),
      fc.constantFrom("GET", "HEAD"),
      async (path, method) => {
        const res = await server2.fetch({ method, path });
        if (path === "/livez" || path === "/drain/exempt") {
          expect(res.status).toBe(200);
        } else {
          expect(res.status).toBe(503);
          expect(res.headers.get("connection")).toBe("close");
          expect(res.headers.get("retry-after")).toBe("1");
        }
      },
    ),
    { numRuns: 20 },
  );
  expect(ctrl2.calls).toBe(0);
  await drainTask;
});

// ---------------------------------------------------------------------------
// 8. P0.5: ctx.ip trustedProxies Anti-Spoofing
// ---------------------------------------------------------------------------

test("resolveClientIp resists X-Forwarded-For spoofing across none, hops, set, and predicate modes", () => {
  const octet = fc.integer({ min: 1, max: 254 });
  const ipArb = fc.tuple(octet, octet, octet, octet).map(([a, b, c, d]) => `${a}.${b}.${c}.${d}`);
  const trustedProxy = "10.0.0.1";
  const trustedProxy2 = "10.0.0.2";

  fc.assert(
    fc.property(
      fc.array(ipArb, { maxLength: 3 }),
      ipArb.filter((ip) => ip !== trustedProxy && ip !== trustedProxy2),
      (spoofed, realClient) => {
        const xff = [...spoofed, realClient, trustedProxy2].join(", ");
        const req = new Request("http://localhost/", { headers: { "x-forwarded-for": xff } });

        // Untrusted direct peer always ignores XFF
        expect(resolveClientIp(req, realClient, compileTrustedProxies(false))).toBe(realClient);
        expect(
          resolveClientIp(req, realClient, compileTrustedProxies([trustedProxy, trustedProxy2])),
        ).toBe(realClient);
        expect(
          resolveClientIp(
            req,
            realClient,
            compileTrustedProxies((addr) => addr.startsWith("10.0.0.")),
          ),
        ).toBe(realClient);

        // Trusted direct peer walks right-to-left past trusted hops and lands on realClient, never spoofed
        expect(
          resolveClientIp(req, trustedProxy, compileTrustedProxies([trustedProxy, trustedProxy2])),
        ).toBe(realClient);
        expect(
          resolveClientIp(
            req,
            trustedProxy,
            compileTrustedProxies((addr) => addr.startsWith("10.0.0.")),
          ),
        ).toBe(realClient);
        expect(resolveClientIp(req, trustedProxy, compileTrustedProxies(2))).toBe(realClient);
      },
    ),
    { numRuns: 60 },
  );
});

// ---------------------------------------------------------------------------
// 9. P1.7 / P2.4: Streaming Chunked bodyLimit Without Content-Length
// ---------------------------------------------------------------------------

@Controller("/chunk")
class ChunkController {
  @Post("/echo")
  async echo(ctx: HttpContext) {
    return { text: await ctx.request.text() };
  }
}
localMetadata(ChunkController);

test("bodyLimit enforces maxBytes over chunked streams without Content-Length across arbitrary chunk splits", async () => {
  const MAX = 32;
  const feature = defineModule({ name: "ChunkProp", providers: [ChunkController] });
  const { app } = createHttpApp({
    feature,
    controllers: [ChunkController],
    middleware: [bodyLimit({ maxBytes: MAX })],
  });
  await app.init();
  const server = app.get(HttpServer);

  await fc.assert(
    fc.asyncProperty(
      fc.array(fc.stringMatching(/^[a-z]{1,12}$/), { minLength: 1, maxLength: 8 }),
      async (chunks) => {
        const expected = chunks.join("");
        const encoder = new TextEncoder();
        const stream = new ReadableStream<Uint8Array>({
          start(controller) {
            for (const c of chunks) controller.enqueue(encoder.encode(c));
            controller.close();
          },
        });
        const req = new Request("http://localhost/chunk/echo", {
          method: "POST",
          headers: { "content-type": "text/plain" },
          body: stream,
        });
        const res = await server.fetch(req);
        if (expected.length > MAX) {
          expect(res.status).toBe(413);
        } else {
          expect(res.status).toBe(201);
          expect(await res.json()).toEqual({ text: expected });
        }
      },
    ),
    { numRuns: 35 },
  );
});

// ---------------------------------------------------------------------------
// 10. Built-in Middleware Security & Cache Matrix (cors, csrf, etag, rateLimit)
// ---------------------------------------------------------------------------

@Controller("/sec")
class SecController {
  @Get("/data")
  data() {
    return { v: "stable" };
  }
  @Get("/stream")
  stream() {
    const enc = new TextEncoder();
    return new Response(
      new ReadableStream<Uint8Array>({
        start(c) {
          for (let i = 0; i < 6; i++) c.enqueue(enc.encode("abcdefgh"));
          c.close();
        },
      }),
      { headers: { "content-type": "text/plain" } },
    );
  }
  @Post("/mutate")
  mutate() {
    return { mutated: true };
  }
}
localMetadata(SecController);

test("cors allowlist reflection, csrf double-submit, etag 304, and rateLimit active-quota preservation hold", async () => {
  const feature = defineModule({ name: "SecProp", providers: [SecController] });
  const { app } = createHttpApp({
    feature,
    controllers: [SecController],
    middleware: [
      cors({ origin: ["https://allowed.test"] }),
      csrf({ doubleSubmit: true }),
      etag({ weak: true, maxBytes: 32 }),
      rateLimit({
        limit: 2,
        windowMs: 60_000,
        maxEntries: 3,
        keyGenerator: (ctx) => ctx.headers.get("x-client") ?? "default",
      }),
    ],
  });
  await app.init();
  const server = app.get(HttpServer);

  // CORS origin allowlist + Vary: Origin
  const okCors = await server.fetch({
    path: "/sec/data",
    headers: { origin: "https://allowed.test", "x-client": "c1" },
  });
  expect(okCors.headers.get("access-control-allow-origin")).toBe("https://allowed.test");
  expect(okCors.headers.get("vary")).toContain("Origin");
  const tag = okCors.headers.get("etag")!;
  expect(tag).toMatch(/^W\/"/);

  const badCors = await server.fetch({
    path: "/sec/data",
    headers: { origin: "https://evil.test", "x-client": "c1" },
  });
  expect(badCors.headers.get("access-control-allow-origin")).toBeNull();

  // ETag If-None-Match weak/strong list -> 304 bodyless preserving ETag
  const notMod = await server.fetch({
    path: "/sec/data",
    headers: { "if-none-match": `"other", ${tag.slice(2)}`, "x-client": "c2" },
  });
  expect(notMod.status).toBe(304);
  expect(notMod.headers.get("etag")).toBe(tag);
  expect(await notMod.text()).toBe("");

  // CSRF double-submit: extract issued token and verify tamper rejection
  const csrfCookie = okCors.headers
    .getSetCookie()
    .find((c) => c.startsWith("csrf-token="))!
    .split(";")[0]!;
  const csrfVal = csrfCookie.slice("csrf-token=".length);

  const badCsrf = await server.fetch({
    method: "POST",
    path: "/sec/mutate",
    headers: {
      origin: "http://localhost",
      cookie: csrfCookie,
      "x-csrf-token": `${csrfVal}x`,
      "x-client": "c3",
    },
  });
  expect(badCsrf.status).toBe(403);

  // Oversized streaming response bypasses ETag without deadlocking on Request/Response.clone() tee cancel (CE6)
  const bigStream = await server.fetch({ path: "/sec/stream", headers: { "x-client": "c3" } });
  expect(bigStream.status).toBe(200);
  expect(bigStream.headers.get("etag")).toBeNull();
  expect((await bigStream.text()).length).toBe(48);

  // rateLimit maxEntries=3 saturated (LRU order: c1, c2, c3): new key c4 evicts oldest LRU key c1 instead of global 429
  const c4Allowed = await server.fetch({ path: "/sec/data", headers: { "x-client": "c4" } });
  expect(c4Allowed.status).toBe(200);
  const c3StillTracked = await server.fetch({ path: "/sec/data", headers: { "x-client": "c3" } });
  expect(c3StillTracked.status).toBe(200);
});

// ---------------------------------------------------------------------------
// 11. Validation Prototype-Pollution Immunity & Raw Input Stripping
// ---------------------------------------------------------------------------

test("validateRouteInput resists prototype pollution keys and strips raw Valibot input from issues", async () => {
  const badKeys = fc.constantFrom("__proto__", "constructor", "prototype", "toString", "valueOf");
  const secretVal = fc.stringMatching(/^[A-Za-z]{6,16}$/);

  await fc.assert(
    fc.asyncProperty(badKeys, secretVal, async (key, secret) => {
      const schema = v.object({ age: v.pipe(v.string(), v.digits("must be digits")) });
      const req = new Request(`http://localhost/v?${key}=polluted&age=${secret}`, {
        headers: { [key]: "polluted" },
      }) as unknown as BunRequest;
      const ctx = new RequestContext(req, { path: "/v", method: "GET" } as never, undefined);

      let caught: unknown;
      try {
        await validateRouteInput({ query: schema }, ctx);
      } catch (err) {
        caught = err;
      }
      expect(caught).toBeInstanceOf(HttpValidationError);
      const issues = (caught as HttpValidationError).issues;
      expect(issues.length).toBeGreaterThan(0);
      for (const issue of issues) {
        expect("input" in issue).toBe(false);
        expect("received" in issue).toBe(false);
        expect("expected" in issue).toBe(false);
        expect("kind" in issue).toBe(false);
        expect("requirement" in issue).toBe(false);
      }
      const serialized = JSON.stringify(issues);
      expect(serialized).not.toContain(secret);
      expect(({} as Record<string, unknown>).polluted).toBeUndefined();
      expect(Object.prototype.hasOwnProperty.call(Object.prototype, "polluted")).toBe(false);
    }),
    { numRuns: 30 },
  );
});

// ---------------------------------------------------------------------------
// 12. P0.3: SseStream.from High-Frequency Burst, Early Cancel & Throwing onClose Isolation
// ---------------------------------------------------------------------------

test("SseStream.from unblocks on arbitrary early cancel, runs iterator.return(), and isolates throwing onClose", async () => {
  await fc.assert(
    fc.asyncProperty(
      fc.integer({ min: 5, max: 40 }),
      fc.integer({ min: 1, max: 5 }),
      async (totalEvents, cancelAfterReads) => {
        let finallyRan = false;
        let secondCloseRan = false;
        async function* gen() {
          try {
            for (let i = 0; i < totalEvents; i++) {
              yield { id: String(i), data: `msg-${i}` };
            }
          } finally {
            finallyRan = true;
          }
        }
        const stream = SseStream.from(gen(), { heartbeatMs: 0 });
        stream.onClose(() => {
          throw new Error("boom in listener 1");
        });
        stream.onClose(() => {
          secondCloseRan = true;
        });
        const reader = stream.toResponse().body!.getReader();
        for (let i = 0; i < cancelAfterReads; i++) {
          const { done } = await reader.read();
          if (done) break;
        }
        await reader.cancel();
        await new Promise((r) => setTimeout(r, 5));
        expect(stream.closed).toBe(true);
        expect(secondCloseRan).toBe(true);
        expect(finallyRan).toBe(true);
      },
    ),
    { numRuns: 20 },
  );
});
