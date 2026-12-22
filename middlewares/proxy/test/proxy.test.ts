import { afterAll, beforeAll, describe, expect, test } from "bun:test";
import { Module } from "@sunxjs/core";
import {
  Controller,
  Get,
  HttpDefinitionError,
  HttpFactory,
  HttpModule,
  type HttpContext,
} from "@sunxjs/http";
import { proxy, reverseProxy } from "../index.ts";

let upstreamServer: ReturnType<typeof Bun.serve> | undefined;
let upstreamOrigin = "";

beforeAll(() => {
  upstreamServer = Bun.serve({
    port: 0,
    async fetch(req) {
      const url = new URL(req.url);

      if (url.pathname === "/echo-stream") {
        // Stream inbound request body straight back without buffering + report received headers
        return new Response(req.body, {
          status: 200,
          headers: {
            "content-type": req.headers.get("content-type") ?? "application/octet-stream",
            "x-got-xff": req.headers.get("x-forwarded-for") ?? "",
            "x-got-xfh": req.headers.get("x-forwarded-host") ?? "",
            "x-got-xfp": req.headers.get("x-forwarded-proto") ?? "",
            "x-got-xfport": req.headers.get("x-forwarded-port") ?? "",
            "x-got-xfprefix": req.headers.get("x-forwarded-prefix") ?? "",
            "x-got-keep-alive": req.headers.get("keep-alive") ?? "stripped",
            "x-got-secret-hop": req.headers.get("x-secret-hop") ?? "stripped",
            "x-got-host": req.headers.get("host") ?? "",
            connection: "keep-alive, x-upstream-private",
            "keep-alive": "timeout=5",
            "x-upstream-private": "do-not-leak",
          },
        });
      }

      if (url.pathname === "/gzip-payload") {
        const compressed = Bun.gzipSync(
          new TextEncoder().encode(`compressed-payload-${"sunx-".repeat(100)}`),
        );
        return new Response(compressed, {
          status: 200,
          headers: {
            "content-type": "text/plain; charset=utf-8",
            "content-encoding": "gzip",
            "content-length": String(compressed.byteLength),
          },
        });
      }

      if (url.pathname === "/redirect") {
        return new Response(null, {
          status: 302,
          headers: {
            location: `${upstreamOrigin}/account/Callback?ok=1`,
          },
        });
      }

      if (url.pathname === "/ssrf-redirect") {
        return new Response(null, {
          status: 302,
          headers: {
            location: "http://169.254.169.254/latest/meta-data/",
          },
        });
      }

      if (url.pathname === "/slow") {
        await Bun.sleep(150);
        return Response.json({ late: true });
      }

      return Response.json({
        path: url.pathname,
        query: url.search,
      });
    },
  });
  upstreamOrigin = upstreamServer.url.origin;
});

afterAll(() => {
  upstreamServer?.stop(true);
});

describe("@sunxjs/http-proxy", () => {
  test("preserves zero-Promise synchronous fast path on non-matching prefix or skipped requests", () => {
    expect(reverseProxy).toBe(proxy);
    const mw = proxy({
      prefix: "/gateway",
      target: upstreamOrigin,
    });
    expect(mw.sync).toBe(true);
    expect(mw.pathPrefix).toBe("/gateway");

    const localCtx = {
      path: "/local/health",
      headers: new Headers(),
    } as unknown as HttpContext;

    const raw = mw.handle(localCtx, (() => new Response("local-fast")) as never);
    expect(raw instanceof Response).toBe(true);
    expect(raw instanceof Promise).toBe(false);
  });

  test("streams request/response bodies zero-buffered, preserves gzip bytes, strips RFC 9110 hop-by-hop + Connection tokens, and attaches anti-smuggling X-Forwarded-*", async () => {
    @Controller("/local")
    class LocalController {
      @Get("/ping")
      ping() {
        return { local: true };
      }
    }

    @Module({
      imports: [
        HttpModule.forRoot({
          server: { trustedProxies: true },
          controllers: [LocalController],
          middleware: [
            proxy({
              prefix: "/up",
              stripPrefix: true,
              target: upstreamOrigin,
              headers: { "x-gateway": "sunx" },
            }),
          ],
        }),
      ],
      providers: [LocalController],
    })
    class AppModule {}

    const app = await HttpFactory.create(AppModule);

    // 1. Non-proxied local route works normally
    const local = await app.inject({ method: "GET", path: "/local/ping" });
    expect(local.status).toBe(200);
    expect(await local.json()).toEqual({ local: true });

    // 2. Multi-chunk streaming body + hop-by-hop stripping + Connection: x-forwarded-for anti-smuggling
    const encoder = new TextEncoder();
    const reqStream = new ReadableStream<Uint8Array>({
      start(controller) {
        controller.enqueue(encoder.encode("part-1|"));
        controller.enqueue(encoder.encode("part-2|"));
        controller.enqueue(encoder.encode("part-3"));
        controller.close();
      },
    });

    const streamRes = await app.inject(
      new Request("http://gateway.sunx.dev:8080/up/echo-stream", {
        method: "POST",
        headers: {
          "content-type": "text/plain",
          "x-forwarded-for": "203.0.113.42",
          // Attempt hop-by-hop smuggling of X-Forwarded-For + custom nominated header
          connection: "keep-alive, x-secret-hop, x-forwarded-for",
          "keep-alive": "timeout=30",
          "x-secret-hop": "must-strip",
        },
        body: reqStream,
      }),
    );

    expect(streamRes.status).toBe(200);
    expect(await streamRes.text()).toBe("part-1|part-2|part-3");
    // Hop-by-hop headers stripped in BOTH directions
    expect(streamRes.headers.get("x-got-keep-alive")).toBe("stripped");
    expect(streamRes.headers.get("x-got-secret-hop")).toBe("stripped");
    expect(streamRes.headers.get("keep-alive")).toBeNull();
    expect(streamRes.headers.get("x-upstream-private")).toBeNull();
    // X-Forwarded-* preserved despite `Connection: x-forwarded-for` smuggling attempt
    expect(streamRes.headers.get("x-got-xff")).toBe("203.0.113.42");
    expect(streamRes.headers.get("x-got-xfh")).toBe("gateway.sunx.dev:8080");
    expect(streamRes.headers.get("x-got-xfp")).toBe("http");
    expect(streamRes.headers.get("x-got-xfport")).toBe("8080");
    expect(streamRes.headers.get("x-got-xfprefix")).toBe("/up");
    expect(streamRes.headers.get("x-got-host")).toBe(new URL(upstreamOrigin).host);

    // 3. Compressed upstream response passes through raw compressed bytes without double-decode mismatch
    const gzRes = await app.inject({
      method: "GET",
      path: "/up/gzip-payload",
      headers: { "accept-encoding": "gzip" },
    });
    expect(gzRes.status).toBe(200);
    expect(gzRes.headers.get("content-encoding")).toBe("gzip");
    const rawGzBytes = new Uint8Array(await gzRes.arrayBuffer());
    expect(String(rawGzBytes.byteLength)).toBe(gzRes.headers.get("content-length")!);
    const gunzipped = new TextDecoder().decode(Bun.gunzipSync(rawGzBytes));
    expect(gunzipped).toStartWith("compressed-payload-sunx-");

    // 4. Upstream 302 Location is rewritten to gateway origin, and external SSRF 302 is NOT followed server-side
    const redir = await app.inject(
      new Request("http://gateway.sunx.dev/up/redirect", { method: "GET" }),
    );
    expect(redir.status).toBe(302);
    expect(redir.headers.get("location")).toBe("http://gateway.sunx.dev/up/account/Callback?ok=1");

    const ssrfRedir = await app.inject(
      new Request("http://gateway.sunx.dev/up/ssrf-redirect", { method: "GET" }),
    );
    expect(ssrfRedir.status).toBe(302);
    expect(ssrfRedir.headers.get("location")).toBe("http://169.254.169.254/latest/meta-data/");

    await app.close();
  });

  test("enforces 504 Gateway Timeout, 502 Bad Gateway, and strict SSRF origin locking", async () => {
    @Controller("/dummy")
    class DummyController {
      @Get("/")
      ok() {
        return { ok: true };
      }
    }

    @Module({
      imports: [
        HttpModule.forRoot({
          controllers: [DummyController],
          middleware: [
            proxy({
              prefix: "/timed",
              stripPrefix: true,
              target: upstreamOrigin,
              timeoutMs: 30,
            }),
            proxy({
              prefix: "/dead",
              stripPrefix: true,
              target: "http://127.0.0.1:1",
              timeoutMs: 1_000,
            }),
            proxy({
              prefix: "/bad-rewrite",
              target: upstreamOrigin,
              rewrite: (p) => (p.includes("hijack") ? "//169.254.169.254/meta" : p),
            }),
            proxy({
              prefix: "/dynamic",
              stripPrefix: true,
              allowedOrigins: [upstreamOrigin],
              target: (ctx) => ctx.headers.get("x-target") ?? upstreamOrigin,
            }),
          ],
        }),
      ],
      providers: [DummyController],
    })
    class SecurityModule {}

    const app = await HttpFactory.create(SecurityModule);

    // 1. Slow upstream -> 504 Gateway Timeout
    const timedOut = await app.inject({ method: "GET", path: "/timed/slow" });
    expect(timedOut.status).toBe(504);

    // 2. Unreachable upstream -> 502 Bad Gateway
    const dead = await app.inject({ method: "GET", path: "/dead/ping" });
    expect(dead.status).toBe(502);

    // 3. SSRF attempts: backslash authority, scheme-relative rewrite, unlisted dynamic origin
    const backslash = await app.inject({ method: "GET", path: "/timed/..%5cevil" });
    // Decoded or raw backslash checks; raw `%5c` stays percent-encoded on locked origin, literal `\` is 400
    expect([200, 400]).toContain(backslash.status);

    const hijackRewrite = await app.inject({ method: "GET", path: "/bad-rewrite/hijack" });
    expect(hijackRewrite.status).toBe(403);

    const dynamicAllowed = await app.inject({
      method: "GET",
      path: "/dynamic/hello?x=1",
      headers: { "x-target": upstreamOrigin },
    });
    expect(dynamicAllowed.status).toBe(200);
    expect(await dynamicAllowed.json()).toEqual({ path: "/hello", query: "?x=1" });

    const dynamicBlocked = await app.inject({
      method: "GET",
      path: "/dynamic/latest/meta-data",
      headers: { "x-target": "http://169.254.169.254" },
    });
    expect(dynamicBlocked.status).toBe(403);

    const doubleSlashPath = await app.inject({
      method: "GET",
      path: "/dynamic//169.254.169.254/meta",
    });
    // Double slash in URL path stays pinned to upstreamOrigin and never dials 169.254.169.254
    expect(doubleSlashPath.status).toBe(200);
    expect(await doubleSlashPath.json()).toEqual({
      path: "/169.254.169.254/meta",
      query: "",
    });

    await app.close();
  });

  test("validates options and SSRF rules eagerly at startup", () => {
    expect(() => proxy({ target: "file:///etc/passwd" })).toThrow(HttpDefinitionError);
    expect(() => proxy({ target: "http://user:pass@example.com" })).toThrow(HttpDefinitionError);
    expect(() => proxy({ target: () => "http://example.com" })).toThrow(HttpDefinitionError);
    expect(() =>
      proxy({
        target: "http://example.com",
        allowedOrigins: ["http://example.com/with-path"],
      }),
    ).toThrow(HttpDefinitionError);
    expect(() => proxy({ target: "http://example.com", timeoutMs: -1 })).toThrow(
      HttpDefinitionError,
    );
    expect(() => proxy({ target: "http://example.com", unknown: 1 } as never)).toThrow(
      HttpDefinitionError,
    );
  });
});
