import { defineModule } from "@sunxjs/core";
import { describe, expect, test } from "bun:test";
import {
  BadRequestError,
  Controller,
  Get,
  getSession,
  HttpDefinitionError,
  HttpFactory,
  HttpModule,
  HttpSession,
  MemorySessionStore,
  Post,
  type RouteContext,
  type SessionOptions,
  type SessionRecord,
  type SessionStore,
  type StandardSchemaV1,
} from "../index.ts";

interface AppSession {
  userId?: string;
  role?: string;
  visits?: number;
  prefs?: { theme: string };
}

const firstCookiePair = (res: Response): string => {
  const cookies = res.headers.getSetCookie();
  expect(cookies.length).toBeGreaterThan(0);
  return cookies[0]!.split(";")[0]!;
};

const createApp = async (
  controllers: (new (...args: never[]) => object)[],
  session?: boolean | SessionOptions<AppSession>,
) => {
  const root = defineModule({
    name: "SessionTestRoot",
    providers: controllers,
    imports: [
      HttpModule.forRoot({
        controllers,
        ...(session !== undefined ? { session } : {}),
      }),
    ],
  });
  return HttpFactory.create(root);
};

describe("built-in HttpModule.session option validation", () => {
  test("rejects unknown keys, invalid ttlMs, empty name, empty secret, and invalid cookies at startup", async () => {
    const badConfigs: unknown[] = [
      null,
      123,
      { unknownKey: true },
      { name: "" },
      { name: "   " },
      { ttlMs: 0 },
      { ttlMs: Number.POSITIVE_INFINITY },
      { maxEntries: 0 },
      { secret: "" },
      { secret: [] },
      { secret: ["ok", ""] },
      { genId: "bad" },
      { skip: "bad" },
      { name: "__Secure-sid", cookie: { secure: false } },
      { name: "__Host-sid" },
      { name: "__Host-sid", cookie: { secure: true, path: "/app" } },
      { name: "__Host-sid", cookie: { secure: true, domain: "example.com" } },
      { cookie: { sameSite: "none" } },
    ];

    @Controller("/noop")
    class NoopController {
      @Get("/")
      ok() {
        return { ok: true };
      }
    }

    for (const cfg of badConfigs) {
      let caught: unknown;
      try {
        await createApp([NoopController], cfg as never);
      } catch (err) {
        caught = err;
      }
      expect(caught).toBeInstanceOf(Error);
      const unwrapped =
        caught instanceof HttpDefinitionError ? caught : (caught as { cause?: unknown }).cause;
      expect(unwrapped).toBeInstanceOf(HttpDefinitionError);
    }
  });

  test("works out-of-the-box via ctx.session with zero configuration, and throws when session: false", async () => {
    @Controller("/builtin")
    class BuiltinController {
      @Post("/set")
      write(ctx: RouteContext) {
        ctx.session.set("userId", "zero-config-user");
        return { id: ctx.session.id };
      }

      @Get("/get")
      read(ctx: RouteContext) {
        return {
          viaProp: ctx.session.get<string>("userId") ?? null,
          viaHelper: getSession<AppSession>(ctx).get("userId") ?? null,
        };
      }
    }

    await using defaultApp = await createApp([BuiltinController]);
    const writeRes = await defaultApp.inject({ method: "POST", url: "/builtin/set" });
    expect(writeRes.status).toBe(201);
    const cookie = firstCookiePair(writeRes);

    const readRes = await defaultApp.inject({ url: "/builtin/get", headers: { cookie } });
    expect(await readRes.json()).toEqual({
      viaProp: "zero-config-user",
      viaHelper: "zero-config-user",
    });

    await using disabledApp = await createApp([BuiltinController], false);
    const disabledRes = await disabledApp.inject({ url: "/builtin/get" });
    expect(disabledRes.status).toBe(500);
  });
});

describe("built-in session lifecycle and cookie behavior", () => {
  test("saveUninitialized defaults to false and avoids setting cookies on untouched sessions", async () => {
    const store = new MemorySessionStore<AppSession>();

    @Controller("/uninit")
    class UninitController {
      @Get("/")
      read(ctx: RouteContext) {
        const s = getSession<AppSession>(ctx);
        return { isNew: s.isNew, isDirty: s.isDirty, userId: s.get("userId") ?? null };
      }
    }

    await using app = await createApp([UninitController], { store });
    const res = await app.inject({ url: "/uninit" });
    expect(res.status).toBe(200);
    expect(await res.json()).toEqual({ isNew: true, isDirty: false, userId: null });
    expect(res.headers.getSetCookie()).toEqual([]);
    expect(store.size).toBe(0);
  });

  test("saveUninitialized: true persists and emits cookie on first request", async () => {
    const store = new MemorySessionStore<AppSession>();

    @Controller("/init")
    class InitController {
      @Get("/")
      read(ctx: RouteContext) {
        return { isNew: ctx.session.isNew, id: ctx.session.id };
      }
    }

    await using app = await createApp([InitController], {
      store,
      saveUninitialized: true,
      ttlMs: 120_000,
    });
    const res = await app.inject({ url: "/init" });
    expect(res.status).toBe(200);
    const setCookie = res.headers.getSetCookie()[0]!;
    expect(setCookie).toContain("HttpOnly");
    expect(setCookie).toContain("SameSite=Lax");
    expect(setCookie).toContain("Max-Age=120");
    expect(store.size).toBe(1);
  });

  test("supports browser-session cookie when cookie: { maxAge: undefined } is passed", async () => {
    @Controller("/browser")
    class BrowserController {
      @Post("/")
      login(ctx: RouteContext) {
        ctx.session.set("userId", "u1");
        return { ok: true };
      }
    }

    await using app = await createApp([BrowserController], {
      cookie: { maxAge: undefined },
      ttlMs: 60_000,
    });
    const res = await app.inject({ method: "POST", url: "/browser" });
    const setCookie = res.headers.getSetCookie()[0]!;
    expect(setCookie).not.toContain("Max-Age=");
    expect(setCookie).not.toContain("Expires=");
  });

  test("supports full CRUD, touch, rolling TTL, and avoids rewriting unchanged non-rolling sessions", async () => {
    const calls: string[] = [];
    const backing = new MemorySessionStore<AppSession>();
    const spyStore: SessionStore<AppSession> = {
      get(id) {
        calls.push(`get:${id}`);
        return backing.get(id);
      },
      set(id, record, ttlMs) {
        calls.push(`set:${id}`);
        backing.set(id, record, ttlMs);
      },
      delete(id) {
        calls.push(`del:${id}`);
        backing.delete(id);
      },
      touch(id, expiresAt, ttlMs) {
        calls.push(`touch:${id}`);
        backing.touch(id, expiresAt, ttlMs);
      },
    };

    @Controller("/crud")
    class CrudController {
      @Post("/seed")
      seed(ctx: RouteContext) {
        const s = getSession<AppSession>(ctx);
        s.set("userId", "u_1").set("role", "member").set("visits", 1);
        return { isDirty: s.isDirty, data: s.data };
      }

      @Get("/read")
      read(ctx: RouteContext) {
        const s = getSession<AppSession>(ctx);
        return {
          isNew: s.isNew,
          hasUser: s.has("userId"),
          userId: s.get("userId"),
          role: s.get("role"),
          data: s.data,
        };
      }

      @Post("/touch")
      touch(ctx: RouteContext) {
        ctx.session.touch();
        return { ok: true };
      }

      @Post("/mutate")
      mutate(ctx: RouteContext) {
        const s = getSession<AppSession>(ctx);
        const deletedRole = s.delete("role");
        const deletedMissing = s.delete("role");
        s.set("visits", (s.get("visits") ?? 0) + 1);
        return { deletedRole, deletedMissing, data: s.data };
      }

      @Post("/clear")
      clear(ctx: RouteContext) {
        ctx.session.clear();
        return { data: ctx.session.data };
      }
    }

    await using app = await createApp([CrudController], { store: spyStore, ttlMs: 60_000 });

    const seedRes = await app.inject({ method: "POST", url: "/crud/seed" });
    expect(await seedRes.json()).toEqual({
      isDirty: true,
      data: { userId: "u_1", role: "member", visits: 1 },
    });
    const cookie = firstCookiePair(seedRes);

    calls.length = 0;
    const readRes = await app.inject({ url: "/crud/read", headers: { cookie } });
    expect(await readRes.json()).toEqual({
      isNew: false,
      hasUser: true,
      userId: "u_1",
      role: "member",
      data: { userId: "u_1", role: "member", visits: 1 },
    });
    expect(calls).toHaveLength(1);
    expect(calls[0]!.startsWith("get:")).toBe(true);
    expect(readRes.headers.getSetCookie()).toEqual([]);

    calls.length = 0;
    const touchRes = await app.inject({ method: "POST", url: "/crud/touch", headers: { cookie } });
    expect(touchRes.status).toBe(201);
    expect(calls.some((c) => c.startsWith("touch:"))).toBe(true);
    expect(calls.some((c) => c.startsWith("set:"))).toBe(false);
    expect(touchRes.headers.getSetCookie().length).toBe(1);

    const mutateRes = await app.inject({
      method: "POST",
      url: "/crud/mutate",
      headers: { cookie },
    });
    expect(await mutateRes.json()).toEqual({
      deletedRole: true,
      deletedMissing: false,
      data: { userId: "u_1", visits: 2 },
    });

    const clearRes = await app.inject({ method: "POST", url: "/crud/clear", headers: { cookie } });
    expect(await clearRes.json()).toEqual({ data: {} });

    const afterClear = await app.inject({ url: "/crud/read", headers: { cookie } });
    expect(await afterClear.json()).toEqual({
      isNew: false,
      hasUser: false,
      userId: undefined,
      role: undefined,
      data: {},
    });

    const rollingCalls: string[] = [];
    const rollingStore: SessionStore<AppSession> = {
      get: (id) => backing.get(id),
      set: (id, rec, ttl) => {
        rollingCalls.push("set");
        backing.set(id, rec, ttl);
      },
      delete: (id) => backing.delete(id),
      touch: (id, exp, ttl) => {
        rollingCalls.push("touch");
        backing.touch(id, exp, ttl);
      },
    };
    await using rollingApp = await createApp([CrudController], {
      store: rollingStore,
      rolling: true,
      ttlMs: 30_000,
    });
    const rollingRes = await rollingApp.inject({ url: "/crud/read", headers: { cookie } });
    expect(rollingRes.status).toBe(200);
    expect(rollingCalls).toEqual(["touch"]);
    expect(rollingRes.headers.getSetCookie()[0]).toContain("Max-Age=30");
  });
});

describe("built-in session security: signing, rotation, regenerate, destroy", () => {
  test("signed cookies support [V2, V1] key rotation and reject tampered cookies before store.get()", async () => {
    let getCalls = 0;
    const backing = new MemorySessionStore<AppSession>();
    const store: SessionStore<AppSession> = {
      get(id) {
        getCalls++;
        return backing.get(id);
      },
      set: (id, rec, ttl) => backing.set(id, rec, ttl),
      delete: (id) => backing.delete(id),
    };

    @Controller("/signed")
    class SignedController {
      @Post("/login")
      login(ctx: RouteContext) {
        ctx.session.set("userId", "alice");
        return { ok: true };
      }

      @Get("/me")
      me(ctx: RouteContext) {
        const s = getSession<AppSession>(ctx);
        return { isNew: s.isNew, userId: s.get("userId") ?? null };
      }
    }

    await using v1App = await createApp([SignedController], { store, secret: "secret-v1" });
    const loginRes = await v1App.inject({ method: "POST", url: "/signed/login" });
    const v1Cookie = firstCookiePair(loginRes);
    expect(v1Cookie).toContain("=s%3A");

    await using v2App = await createApp([SignedController], {
      store,
      secret: ["secret-v2", "secret-v1"],
    });
    const okRes = await v2App.inject({ url: "/signed/me", headers: { cookie: v1Cookie } });
    expect(await okRes.json()).toEqual({ isNew: false, userId: "alice" });

    getCalls = 0;
    const tampered = `${v1Cookie}x`;
    const badRes = await v2App.inject({ url: "/signed/me", headers: { cookie: tampered } });
    expect(await badRes.json()).toEqual({ isNew: true, userId: null });
    expect(getCalls).toBe(0);
  });

  test("regenerate() rotates ID, deletes old persisted ID, blocks replay, and supports nextData", async () => {
    const store = new MemorySessionStore<AppSession>();

    @Controller("/fixation")
    class FixationController {
      @Post("/pre")
      pre(ctx: RouteContext) {
        const s = getSession<AppSession>(ctx);
        s.set("role", "guest");
        return { id: s.id };
      }

      @Post("/login")
      login(ctx: RouteContext) {
        const s = getSession<AppSession>(ctx);
        const oldId = s.id;
        s.regenerate({ userId: "bob", role: "admin" });
        return { oldId, newId: s.id, data: s.data };
      }

      @Get("/me")
      me(ctx: RouteContext) {
        const s = getSession<AppSession>(ctx);
        return { isNew: s.isNew, id: s.id, data: s.data };
      }
    }

    await using app = await createApp([FixationController], { store });
    const preRes = await app.inject({ method: "POST", url: "/fixation/pre" });
    const oldCookie = firstCookiePair(preRes);
    const preBody = (await preRes.json()) as { id: string };

    const loginRes = await app.inject({
      method: "POST",
      url: "/fixation/login",
      headers: { cookie: oldCookie },
    });
    const loginBody = (await loginRes.json()) as {
      oldId: string;
      newId: string;
      data: AppSession;
    };
    expect(loginBody.oldId).toBe(preBody.id);
    expect(loginBody.newId).not.toBe(loginBody.oldId);
    expect(loginBody.data).toEqual({ userId: "bob", role: "admin" });

    expect(store.get(preBody.id)).toBeUndefined();
    const replayRes = await app.inject({ url: "/fixation/me", headers: { cookie: oldCookie } });
    expect(await replayRes.json()).toMatchObject({ isNew: true, data: {} });

    const newCookie = firstCookiePair(loginRes);
    const meRes = await app.inject({ url: "/fixation/me", headers: { cookie: newCookie } });
    expect(await meRes.json()).toEqual({
      isNew: false,
      id: loginBody.newId,
      data: { userId: "bob", role: "admin" },
    });
  });

  test("destroy() deletes store entry, expires client cookie, and blocks post-destroy mutations", async () => {
    const store = new MemorySessionStore<AppSession>();

    @Controller("/auth")
    class AuthController {
      @Post("/login")
      login(ctx: RouteContext) {
        ctx.session.set("userId", "carol");
        return { ok: true };
      }

      @Post("/logout")
      logout(ctx: RouteContext) {
        const s = getSession<AppSession>(ctx);
        s.destroy();
        s.destroy();
        expect(s.isDestroyed).toBe(true);
        expect(() => s.set("userId", "evil")).toThrow(HttpDefinitionError);
        expect(() => s.delete("userId")).toThrow(HttpDefinitionError);
        expect(() => s.clear()).toThrow(HttpDefinitionError);
        expect(() => s.touch()).toThrow(HttpDefinitionError);
        expect(() => s.regenerate()).toThrow(HttpDefinitionError);
        expect(() => s.flash("msg", "hi")).toThrow(HttpDefinitionError);
        expect(() => s.consumeFlash("msg")).toThrow(HttpDefinitionError);
        return { ok: true };
      }

      @Get("/me")
      me(ctx: RouteContext) {
        const s = getSession<AppSession>(ctx);
        return { isNew: s.isNew, userId: s.get("userId") ?? null };
      }
    }

    await using app = await createApp([AuthController], { store });
    const loginRes = await app.inject({ method: "POST", url: "/auth/login" });
    const cookie = firstCookiePair(loginRes);
    expect(store.size).toBe(1);

    const logoutRes = await app.inject({
      method: "POST",
      url: "/auth/logout",
      headers: { cookie },
    });
    expect(logoutRes.status).toBe(201);
    expect(store.size).toBe(0);
    expect(logoutRes.headers.getSetCookie()[0]).toContain("Max-Age=0");

    const meRes = await app.inject({ url: "/auth/me", headers: { cookie } });
    expect(await meRes.json()).toEqual({ isNew: true, userId: null });
  });
});

describe("built-in session flash messages, error paths, skip, and Input handlers", () => {
  test("flash(), peekFlash(), and consumeFlash() work across PRG redirect flow in lazy mode", async () => {
    @Controller("/form")
    class FormController {
      @Post("/submit")
      submit(ctx: RouteContext) {
        ctx.session.flash("notice", "Saved!");
        return ctx.redirect("/form/done", 303);
      }

      @Get("/done")
      done(ctx: RouteContext) {
        const s = ctx.session;
        const peeked = s.peekFlash<string>("notice");
        const consumed = s.consumeFlash<string>("notice");
        const again = s.consumeFlash<string>("notice");
        return { peeked, consumed, again, data: s.data };
      }
    }

    await using app = await createApp([FormController]);
    const postRes = await app.inject({ method: "POST", url: "/form/submit" });
    expect(postRes.status).toBe(303);
    const cookie = firstCookiePair(postRes);

    const doneRes = await app.inject({ url: "/form/done", headers: { cookie } });
    expect(await doneRes.json()).toEqual({
      peeked: "Saved!",
      consumed: "Saved!",
      again: undefined,
      data: {},
    });

    const secondRes = await app.inject({ url: "/form/done", headers: { cookie } });
    expect(await secondRes.json()).toEqual({
      peeked: undefined,
      consumed: undefined,
      again: undefined,
      data: {},
    });
  });

  test("commits session changes and Set-Cookie even when handler throws an error (both lazy sync and custom store modes)", async () => {
    @Controller("/err")
    class ErrController {
      @Post("/fail")
      fail(ctx: RouteContext) {
        ctx.session.set("userId", "persisted-on-error");
        throw new BadRequestError("boom");
      }

      @Get("/me")
      me(ctx: RouteContext) {
        return { userId: ctx.session.get<string>("userId") ?? null };
      }
    }

    // 1. Lazy sync default MemorySessionStore mode (Tier 2 fast route throwing error)
    await using lazyApp = await createApp([ErrController]);
    const lazyErr = await lazyApp.inject({ method: "POST", url: "/err/fail" });
    expect(lazyErr.status).toBe(400);
    const lazyCookie = firstCookiePair(lazyErr);
    const lazyMe = await lazyApp.inject({ url: "/err/me", headers: { cookie: lazyCookie } });
    expect(await lazyMe.json()).toEqual({ userId: "persisted-on-error" });

    // 2. Custom store eager mode
    const store = new MemorySessionStore<AppSession>();
    await using eagerApp = await createApp([ErrController], { store });
    const errRes = await eagerApp.inject({ method: "POST", url: "/err/fail" });
    expect(errRes.status).toBe(400);
    const cookie = firstCookiePair(errRes);
    const meRes = await eagerApp.inject({ url: "/err/me", headers: { cookie } });
    expect(await meRes.json()).toEqual({ userId: "persisted-on-error" });
  });

  test("supports async store, skip predicate, and schema-validated RouteContext handler", async () => {
    const map = new Map<string, SessionRecord<AppSession>>();
    const asyncStore: SessionStore<AppSession> = {
      async get(id) {
        await Promise.resolve();
        return map.get(id);
      },
      async set(id, rec) {
        await Promise.resolve();
        map.set(id, rec);
      },
      async delete(id) {
        await Promise.resolve();
        map.delete(id);
      },
    };

    const querySchema: StandardSchemaV1<{ name: string }> = {
      "~standard": {
        version: 1,
        vendor: "test",
        validate(value) {
          const obj = value as Record<string, unknown>;
          return { value: { name: String(obj.name ?? "") } };
        },
      },
    };

    @Controller("/async")
    class AsyncController {
      @Get("/skip")
      skipped() {
        return { ok: true };
      }

      @Post("/save", { query: querySchema })
      save(ctx: RouteContext<{ query: typeof querySchema }>) {
        ctx.session.set("userId", ctx.query.name);
        return { saved: ctx.query.name };
      }

      @Get("/read")
      read(ctx: RouteContext) {
        return { userId: getSession<AppSession>(ctx).get("userId") ?? null };
      }
    }

    await using app = await createApp([AsyncController], {
      store: asyncStore,
      saveUninitialized: true,
      skip: async (ctx) => {
        await Promise.resolve();
        return ctx.path === "/async/skip";
      },
    });

    const skipRes = await app.inject({ url: "/async/skip" });
    expect(skipRes.status).toBe(200);
    expect(skipRes.headers.getSetCookie()).toEqual([]);

    const saveRes = await app.inject({ method: "POST", url: "/async/save?name=dana" });
    expect(saveRes.status).toBe(201);
    const cookie = firstCookiePair(saveRes);

    const readRes = await app.inject({ url: "/async/read", headers: { cookie } });
    expect(await readRes.json()).toEqual({ userId: "dana" });
  });
});

describe("MemorySessionStore & HttpSession safety", () => {
  test("enforces TTL, maxEntries eviction, structuredClone isolation, and dispose()", async () => {
    const store = new MemorySessionStore<AppSession>(2, 60_000);
    const future = Date.now() + 10_000;
    const past = Date.now() - 1;

    store.set("expired", { data: { userId: "old" }, expiresAt: past }, 10_000);
    expect(store.size).toBe(0);

    const payload: AppSession = { userId: "a", prefs: { theme: "dark" } };
    store.set("s1", { data: payload, expiresAt: future }, 10_000);
    payload.prefs!.theme = "light";
    const loaded = store.get("s1")!;
    expect(loaded.data.prefs?.theme).toBe("dark");
    loaded.data.prefs!.theme = "solarized";
    expect(store.get("s1")!.data.prefs?.theme).toBe("dark");

    store.set("s2", { data: { userId: "b" }, expiresAt: future }, 10_000);
    expect(store.get("s1")!.data.userId).toBe("a");
    store.set("s3", { data: { userId: "c" }, expiresAt: future }, 10_000);
    expect(store.size).toBe(2);
    expect(store.get("s2")).toBeUndefined();
    expect(store.get("s1")?.data.userId).toBe("a");
    expect(store.get("s3")?.data.userId).toBe("c");

    store.set("short", { data: { userId: "temp" }, expiresAt: Date.now() + 20 }, 20);
    await Bun.sleep(35);
    expect(store.get("short")).toBeUndefined();

    store.dispose();
    expect(store.size).toBe(0);
  });

  test("strips prototype-pollution keys on hydration and rejects them on direct write", () => {
    const poisoned = JSON.parse(
      '{"__proto__":{"polluted":true},"constructor":"bad","prototype":"bad","safe":"ok"}',
    ) as Record<string, unknown>;
    const sess = new HttpSession("sid-1", () => "sid-2", poisoned, false);

    expect(Object.getPrototypeOf(sess.data)).toBeNull();
    expect(sess.data).toEqual({ safe: "ok" });
    expect(({} as Record<string, unknown>).polluted).toBeUndefined();
    expect(() => sess.set("__proto__", "x")).toThrow(HttpDefinitionError);
    expect(() => sess.set("constructor", "x")).toThrow(HttpDefinitionError);
    expect(() => sess.set("prototype", "x")).toThrow(HttpDefinitionError);
    expect(() => sess.flash("__proto__", "x")).toThrow(HttpDefinitionError);
    expect(() => sess.set("__sunx_flash__", "x")).toThrow(HttpDefinitionError);
  });
});
