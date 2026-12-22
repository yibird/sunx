import { afterEach, expect, test } from "bun:test";
import type { BunRequest } from "bun";
import { defineModule } from "@sunxjs/core";
import {
  Controller,
  CookieJar,
  Get,
  HttpDefinitionError,
  HttpError,
  type HttpContext,
  type RouteContext,
} from "../index.ts";
import { closeApps, localMetadata, startHttp } from "./support.ts";

afterEach(closeApps);

const STATE = Symbol("state");

@Controller("/ctx")
class ContextController {
  @Get("/inspect/:id")
  inspect(ctx: RouteContext<"/inspect/:id">) {
    const sizeBefore = ctx.state.size;
    ctx.state.set(STATE, "shared");
    return {
      params: ctx.params,
      query: [...ctx.query.entries()],
      header: ctx.headers.get("x-in"),
      method: ctx.method,
      path: ctx.path,
      sizeBefore,
      state: ctx.state.get(STATE),
    };
  }

  @Get("/abort")
  abort(ctx: HttpContext) {
    ctx.abort(new Error("stop"));
    return { aborted: ctx.signal.aborted, reason: (ctx.signal.reason as Error).message };
  }

  @Get("/helpers")
  helpers(ctx: HttpContext) {
    const json = ctx.json({ a: 1 }, { status: 202 });
    const text = ctx.text("t", { headers: { "x-h": "1" } });
    const html = ctx.html("<p>x</p>");
    const moved = ctx.redirect("/elsewhere", 307);
    const empty = ctx.noContent();
    return {
      json: { status: json.status, type: json.headers.get("content-type") },
      text: {
        status: text.status,
        type: text.headers.get("content-type"),
        header: text.headers.get("x-h"),
      },
      html: { status: html.status, type: html.headers.get("content-type") },
      redirect: { status: moved.status, location: moved.headers.get("location") },
      noContent: empty.status,
    };
  }

  @Get("/cookies")
  cookies(ctx: HttpContext) {
    const session = ctx.cookies.get("session");
    const has = ctx.cookies.has("session");
    const entries = [...ctx.cookies.entries()].sort();
    ctx.cookies.set("a", "1", { httpOnly: true, sameSite: "lax" });
    ctx.cookies.set("b", "2", { path: "/ctx" });
    ctx.cookies.delete("old", { httpOnly: true });
    return { session, has, entries };
  }

  @Get("/cookies-error")
  cookiesError(ctx: HttpContext) {
    ctx.cookies.set("on-error", "yes");
    throw new HttpError(409, "conflict", { details: { reason: "cookie" } });
  }
}

localMetadata(ContextController);

async function started() {
  const feature = defineModule({ name: "Context", providers: [ContextController] });
  return startHttp({ feature, controllers: [{ controller: ContextController, module: feature }] });
}

test("request context exposes params, query, headers and per-request state", async () => {
  const { server } = await started();
  for (let attempt = 0; attempt < 2; attempt++) {
    const response = await fetch(`${server.url!}/ctx/inspect/42?a=1&b=2`, {
      headers: { "x-in": "in" },
    });
    expect(await response.json()).toEqual({
      params: { id: "42" },
      query: [
        ["a", "1"],
        ["b", "2"],
      ],
      header: "in",
      method: "GET",
      path: "/ctx/inspect/:id",
      sizeBefore: 0,
      state: "shared",
    });
  }
});

test("request context abort and response helpers", async () => {
  const { server } = await started();
  const aborted = await (await fetch(`${server.url!}/ctx/abort`)).json();
  expect(aborted).toEqual({ aborted: true, reason: "stop" });

  const helpers = (await (await fetch(`${server.url!}/ctx/helpers`)).json()) as {
    json: { status: number; type: string };
    text: { status: number; type: string; header: string };
    html: { status: number; type: string };
    redirect: { status: number; location: string };
    noContent: number;
  };
  expect(helpers.json.status).toBe(202);
  expect(helpers.json.type).toContain("application/json");
  expect(helpers.text).toEqual({
    status: 200,
    type: expect.stringContaining("text/plain"),
    header: "1",
  });
  expect(helpers.html.status).toBe(200);
  expect(helpers.html.type).toContain("text/html");
  expect(helpers.redirect).toEqual({ status: 307, location: "/elsewhere" });
  expect(helpers.noContent).toBe(204);
});

test("reads request cookies and writes multiple Set-Cookie headers, including errors", async () => {
  const { server } = await started();
  const response = await fetch(`${server.url!}/ctx/cookies`, {
    headers: { cookie: "session=hello%20world; other=2; malformed; =x" },
  });
  expect(await response.json()).toEqual({
    session: "hello world",
    has: true,
    entries: [
      ["other", "2"],
      ["session", "hello world"],
    ],
  });
  const cookies = response.headers.getSetCookie();
  expect(cookies).toHaveLength(3);
  expect(cookies).toContainEqual(expect.stringMatching(/^a=1;.*HttpOnly/i));
  expect(cookies).toContainEqual(expect.stringMatching(/^b=2;.*Path=\/ctx/i));
  expect(cookies).toContainEqual(expect.stringMatching(/^old=;.*Max-Age=0/i));

  const failed = await fetch(`${server.url!}/ctx/cookies-error`);
  expect(failed.status).toBe(409);
  expect(await failed.json()).toEqual({
    statusCode: 409,
    message: "conflict",
    details: { reason: "cookie" },
  });
  expect(failed.headers.getSetCookie()).toContainEqual(expect.stringMatching(/^on-error=yes/));

  const malformed = await fetch(`${server.url!}/ctx/cookies`, {
    headers: { cookie: "bad=%E0%A4%A" },
  });
  expect(malformed.status).toBe(200);
  expect(await malformed.json()).toEqual({
    session: undefined,
    has: false,
    entries: [["bad", "%E0%A4%A"]],
  });
});

test("CookieJar validates browser-rejected attributes and applies pending cookies", async () => {
  const request = new Request("http://localhost/", {
    headers: { cookie: "a=1; b=encoded%20b" },
  }) as unknown as BunRequest;
  const jar = new CookieJar(request);
  expect(jar.get("a")).toBe("1");
  expect(jar.get("b")).toBe("encoded b");
  expect(jar.has("a")).toBe(true);
  expect([...jar.entries()]).toEqual([
    ["a", "1"],
    ["b", "encoded b"],
  ]);

  const untouched = new Response("plain");
  expect(jar.apply(untouched)).toBe(untouched);

  expect(() => jar.set("__Secure-token", "v")).toThrow(HttpDefinitionError);
  expect(() => jar.set("__Host-token", "v", { secure: true, domain: "example.test" })).toThrow(
    HttpDefinitionError,
  );
  expect(() => jar.set("__Host-token", "v", { secure: true, path: "/sub" })).toThrow(
    HttpDefinitionError,
  );
  expect(() => jar.set("loose", "v", { sameSite: "none" })).toThrow(HttpDefinitionError);
  expect(() => jar.set("__Host-ok", "v", { secure: true, path: "/" })).not.toThrow();
  expect(() => jar.set("secure-none", "v", { sameSite: "none", secure: true })).not.toThrow();

  const applied = jar.apply(new Response("ok", { status: 201 }));
  expect(applied.status).toBe(201);
  expect(await applied.text()).toBe("ok");
  expect(applied.headers.getSetCookie()).toHaveLength(2);
  expect(jar.apply(new Response("again")).headers.getSetCookie()).toHaveLength(2);
});

test("CookieJar supports getAll() and HMAC-SHA256 signed cookies with key rotation and tamper protection", () => {
  const secretV1 = "secret-key-v1";
  const secretV2 = "secret-key-v2";

  // 1. 写入签名 Cookie（含空值测试）
  const reqWrite = new Request("http://localhost/", {
    headers: { cookie: "a=1; b=2" },
  }) as unknown as BunRequest;
  const writeJar = new CookieJar(reqWrite);
  expect(writeJar.getAll()).toEqual({ a: "1", b: "2" });
  expect(Object.getPrototypeOf(writeJar.getAll())).toBeNull();
  expect(Object.isFrozen(writeJar.getAll())).toBe(true);

  writeJar.setSigned("sid", "user.42", secretV1, { httpOnly: true, path: "/" });
  writeJar.setSigned("empty", "", secretV1);
  const res = writeJar.apply(new Response("ok"));
  const setCookies = res.headers.getSetCookie();
  const sidPair = setCookies.find((c) => c.startsWith("sid="))!.split(";")[0]!;
  const emptyPair = setCookies.find((c) => c.startsWith("empty="))!.split(";")[0]!;

  // 2. 使用原密钥与轮换密钥数组均可验签成功
  const reqRead = new Request("http://localhost/", {
    headers: { cookie: `${sidPair}; ${emptyPair}; plain=hello; badfmt=s:nosig; badmac=s:val.!!!` },
  }) as unknown as BunRequest;
  const readJar = new CookieJar(reqRead);
  expect(readJar.getSigned("sid", secretV1)).toBe("user.42");
  expect(readJar.getSigned("sid", [secretV2, secretV1])).toBe("user.42");
  expect(readJar.getSigned("empty", secretV1)).toBe("");

  // 3. 篡改值、错误密钥、未签名或非法格式均返回 undefined
  expect(readJar.getSigned("sid", secretV2)).toBeUndefined();
  expect(readJar.getSigned("plain", secretV1)).toBeUndefined();
  expect(readJar.getSigned("badfmt", secretV1)).toBeUndefined();
  expect(readJar.getSigned("badmac", secretV1)).toBeUndefined();
  expect(readJar.getSigned("missing", secretV1)).toBeUndefined();

  // 4. 跨 Cookie 名称搬运攻击（把 sid 的签名值改名成 admin）必须验签失败
  const transplanted = sidPair.replace(/^sid=/, "admin=");
  const transplantJar = new CookieJar(
    new Request("http://localhost/", {
      headers: { cookie: transplanted },
    }) as unknown as BunRequest,
  );
  expect(transplantJar.getSigned("admin", secretV1)).toBeUndefined();

  // 5. 非法密钥抛 HttpDefinitionError
  expect(() => writeJar.setSigned("x", "1", "")).toThrow(HttpDefinitionError);
  expect(() => writeJar.setSigned("x", "1", [])).toThrow(HttpDefinitionError);
  expect(() => writeJar.setSigned("x", "1", ["ok", ""])).toThrow(HttpDefinitionError);
  expect(() => readJar.getSigned("sid", "")).toThrow(HttpDefinitionError);
});
