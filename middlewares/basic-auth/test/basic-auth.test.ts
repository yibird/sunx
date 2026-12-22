import { describe, expect, test } from "bun:test";
import { Module } from "@sunxjs/core";
import {
  Controller,
  Get,
  HttpDefinitionError,
  HttpFactory,
  HttpModule,
  type HttpContext,
} from "@sunxjs/http";
import { basicAuth, getBasicAuthUser } from "../index.ts";

function encodeBasic(user: string, pass: string): string {
  return `Basic ${Buffer.from(`${user}:${pass}`, "utf8").toString("base64")}`;
}

describe("@sunxjs/http-basic-auth", () => {
  test("preserves zero-Promise synchronous fast path on authenticated and skipped requests", () => {
    const mw = basicAuth({ username: "prometheus", password: "s3cr3t:with:colons" });
    expect(mw.sync).toBe(true);

    const state = new Map<symbol, unknown>();
    const authedReq = new Request("http://localhost/metrics", {
      headers: { authorization: encodeBasic("prometheus", "s3cr3t:with:colons") },
    });
    const fakeCtx = {
      path: "/metrics",
      headers: authedReq.headers,
      set(k: { readonly key: symbol } | symbol, v: unknown) {
        state.set(typeof k === "symbol" ? k : (k as { key: symbol }).key, v);
      },
      get(k: { readonly key: symbol } | symbol) {
        return state.get(typeof k === "symbol" ? k : (k as { key: symbol }).key);
      },
    } as unknown as HttpContext;

    const raw = mw.handle(fakeCtx, (() => new Response("up 1\n")) as never);
    expect(raw instanceof Response).toBe(true);
    expect(raw instanceof Promise).toBe(false);
    expect(getBasicAuthUser(fakeCtx)).toBe("prometheus");
  });

  test("verifies multi-user static credentials, UTF-8 & colon passwords, unknown users, and emits RFC 7617 WWW-Authenticate on 401", async () => {
    @Controller("/internal")
    class InternalController {
      @Get("/metrics")
      metrics(ctx: HttpContext) {
        return {
          ok: true,
          user: ctx.basicAuthUser,
          helperMatch: getBasicAuthUser(ctx) === ctx.basicAuthUser,
        };
      }

      @Get("/livez")
      livez() {
        return { live: true };
      }
    }

    @Module({
      imports: [
        HttpModule.forRoot({
          controllers: [InternalController],
          middleware: [
            basicAuth({
              realm: "Staging Preview",
              users: {
                prometheus: "p@ss:word:123",
                预览员: "密码🚀2026",
              },
              skip: (ctx) => ctx.path === "/internal/livez",
            }),
          ],
        }),
      ],
      providers: [InternalController],
    })
    class AppModule {}

    const app = await HttpFactory.create(AppModule, { logger: false });
    try {
      // 1. Skipped public probe works without credentials
      const live = await app.inject("/internal/livez");
      expect(live.status).toBe(200);

      // 2. Missing Authorization -> 401 + WWW-Authenticate + Cache-Control: no-store
      const missing = await app.inject("/internal/metrics");
      expect(missing.status).toBe(401);
      expect(missing.headers.get("www-authenticate")).toBe(
        'Basic realm="Staging Preview", charset="UTF-8"',
      );
      expect(missing.headers.get("cache-control")).toBe("no-store");

      // 3. Unknown username -> 401 (constant-time path against all pre-hashed users)
      const unknownUser = await app.inject({
        method: "GET",
        path: "/internal/metrics",
        headers: { authorization: encodeBasic("ghost_user", "p@ss:word:123") },
      });
      expect(unknownUser.status).toBe(401);
      expect(unknownUser.headers.get("www-authenticate")).toBe(
        'Basic realm="Staging Preview", charset="UTF-8"',
      );

      // 4. Known username with wrong password -> 401
      const wrongPass = await app.inject({
        method: "GET",
        path: "/internal/metrics",
        headers: { authorization: encodeBasic("prometheus", "wrong") },
      });
      expect(wrongPass.status).toBe(401);

      // 5. Malformed Base64, wrong scheme, or missing ':' separator -> 401
      for (const badHeader of [
        "Bearer abc.def.ghi",
        "Basic !!!not-base64!!!",
        `Basic ${Buffer.from("nocolonhere").toString("base64")}`,
      ]) {
        const res = await app.inject({
          method: "GET",
          path: "/internal/metrics",
          headers: { authorization: badHeader },
        });
        expect(res.status).toBe(401);
      }

      // 6. Valid credential with colons in password + case-insensitive "basic" scheme
      const ok1 = await app.inject({
        method: "GET",
        path: "/internal/metrics",
        headers: {
          authorization: encodeBasic("prometheus", "p@ss:word:123").replace(/^Basic/, "bAsIc"),
        },
      });
      expect(ok1.status).toBe(200);
      expect(await ok1.json()).toEqual({ ok: true, user: "prometheus", helperMatch: true });

      // 7. Valid UTF-8 username & password (RFC 7617 charset="UTF-8")
      const okUtf8 = await app.inject({
        method: "GET",
        path: "/internal/metrics",
        headers: { authorization: encodeBasic("预览员", "密码🚀2026") },
      });
      expect(okUtf8.status).toBe(200);
      expect(await okUtf8.json()).toEqual({ ok: true, user: "预览员", helperMatch: true });
    } finally {
      await app.close();
    }
  });

  test("validates credentials, RFC 7617 username constraints, and realm header-injection safety at startup", () => {
    expect(() => basicAuth({} as never)).toThrow(HttpDefinitionError);
    expect(() => basicAuth({ users: {} })).toThrow(HttpDefinitionError);
    expect(() =>
      basicAuth({
        users: { admin: "123" },
        username: "other",
        password: "456",
      }),
    ).toThrow(HttpDefinitionError);
    expect(() => basicAuth({ username: "bad:user", password: "secret" })).toThrow(
      HttpDefinitionError,
    );
    expect(() => basicAuth({ username: "admin", password: "" })).toThrow(HttpDefinitionError);
    expect(() =>
      basicAuth({
        users: [
          { username: "dup", password: "a" },
          { username: "dup", password: "b" },
        ],
      }),
    ).toThrow(HttpDefinitionError);
    expect(() =>
      basicAuth({ username: "admin", password: "secret", realm: 'Bad"\r\nInjected: 1' }),
    ).toThrow(HttpDefinitionError);
    expect(() => basicAuth({ username: "admin", password: "secret", unknown: 1 } as never)).toThrow(
      HttpDefinitionError,
    );
  });
});
