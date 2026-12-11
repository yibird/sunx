import { expect, test } from "bun:test";
import type { BunRequest, ServerWebSocket } from "bun";
import {
  createApp,
  createLogger,
  defineModule,
  Module,
  type ModuleRef,
  type ModuleRegistry,
} from "@sunx/core";
import { Type } from "@sinclair/typebox";
import * as v from "valibot";
import { typebox } from "@sunx/http/typebox";
import {
  Controller,
  CookieJar,
  createSchemaAdapter,
  defineController,
  describeController,
  ErrorFilter,
  WebSocket,
  Get,
  HttpDefinitionError,
  HttpError,
  HttpModule,
  HttpServer,
  HttpValidationError,
  OnMessage,
  OnOpen,
  SseStream,
  type HttpContext,
  type HttpMiddleware,
  type RouteInfo,
  type SseEvent,
  type StandardSchemaV1,
} from "../index.ts";
import { createHandlerInput, HandlerInput, RequestContext } from "../src/context/context.ts";
import { isErrorFilterClass } from "../src/error/filter.ts";
import { composeMiddleware } from "../src/middleware/compose.ts";
import { joinRoutePath, normalizePrefix } from "../src/route/metadata.ts";
import { normalizeResult, prepareResponseHeaders } from "../src/route/responses.ts";
import { RequestTracker } from "../src/server/request-tracker.ts";
import { validateRouteInput } from "../src/validation/input.ts";
import { assertRouteSchemas } from "../src/validation/schema.ts";
import { createSocketRuntime, discoverGateway, type GatewaySocketData } from "../src/ws/runtime.ts";
import { localMetadata } from "./support.ts";

function fakeRoute(overrides: Partial<RouteInfo> = {}): RouteInfo {
  return Object.freeze({
    method: "GET",
    path: "/test",
    controller: "TestController",
    handler: "test",
    module: "TestModule",
    metadata: new Map(),
    sse: false,
    ...overrides,
  });
}

function fakeModuleRef(name = "TestModule"): ModuleRef {
  return {
    name,
    get() {
      throw new Error("not implemented");
    },
    resolve() {
      return Promise.reject(new Error("not implemented"));
    },
    createScope() {
      return {
        id: 1,
        kind: "request",
        resolve: () => Promise.reject(new Error("not implemented")),
        dispose: async () => {},
        [Symbol.asyncDispose]: async () => {},
      };
    },
  };
}

// ---------------------------------------------------------------------------
// 1. CookieJar RFC 6265 语义与边界
// ---------------------------------------------------------------------------

test("CookieJar follows RFC 6265 first-cookie-wins and unquotes double-quoted values", () => {
  const request = new Request("http://localhost/", {
    headers: {
      cookie: 'dup=first; dup=second; quoted="hello%20world"; empty=""; single="',
    },
  }) as unknown as BunRequest;
  const jar = new CookieJar(request);

  expect(jar.get("dup")).toBe("first");
  expect(jar.get("quoted")).toBe("hello world");
  expect(jar.get("empty")).toBe("");
  expect(jar.get("single")).toBe('"');
  expect([...jar.entries()]).toEqual([
    ["dup", "first"],
    ["quoted", "hello world"],
    ["empty", ""],
    ["single", '"'],
  ]);
});

test("CookieJar.delete validates browser-accepted prefix/sameSite rules and keeps composite path/domain keys", () => {
  const request = new Request("http://localhost/") as unknown as BunRequest;
  const jar = new CookieJar(request);

  expect(() => jar.delete("__Secure-sid")).toThrow(HttpDefinitionError);
  expect(() => jar.delete("__Host-sid", { secure: true, path: "/sub" })).toThrow(
    HttpDefinitionError,
  );
  expect(() => jar.delete("__Host-sid", { secure: true, domain: "example.test" })).toThrow(
    HttpDefinitionError,
  );
  expect(() => jar.delete("cross", { sameSite: "none" })).toThrow(HttpDefinitionError);
  expect(() => jar.delete("__Host-sid", { secure: true, path: "/" })).not.toThrow();

  // 不同 path 的 delete + set 应同时输出两条 Set-Cookie，不被同名覆盖。
  const migrationJar = new CookieJar(request);
  migrationJar.delete("sid", { path: "/old" });
  migrationJar.set("sid", "new-val", { path: "/" });
  migrationJar.set("sid", "domain-val", { path: "/", domain: "sub.example.test" });

  const applied = migrationJar.apply(new Response("ok"));
  const cookies = applied.headers.getSetCookie();
  expect(cookies).toHaveLength(3);
  expect(
    cookies.some((c) => c.startsWith("sid=;") && c.includes("Path=/old") && /Max-Age=0/i.test(c)),
  ).toBe(true);
  expect(
    cookies.some(
      (c) => c.startsWith("sid=new-val;") && c.includes("Path=/") && !c.includes("Domain="),
    ),
  ).toBe(true);
  expect(
    cookies.some((c) => c.startsWith("sid=domain-val;") && c.includes("Domain=sub.example.test")),
  ).toBe(true);

  // 同 name + path + domain 的后写覆盖前写。
  const overwriteJar = new CookieJar(request);
  overwriteJar.set("k", "v1", { path: "/a" });
  overwriteJar.set("k", "v2", { path: "/a" });
  const overwritten = overwriteJar.apply(new Response("ok")).headers.getSetCookie();
  expect(overwritten).toHaveLength(1);
  expect(overwritten[0]).toContain("k=v2");
});

// ---------------------------------------------------------------------------
// 2. SseStream 帧安全、背压防死锁、生成器回收、onClose 隔离、心跳校验
// ---------------------------------------------------------------------------

test("SseStream validates heartbeatMs and event framing fields against injection", async () => {
  expect(() => new SseStream({ heartbeatMs: -1 })).toThrow(HttpDefinitionError);
  expect(() => new SseStream({ heartbeatMs: Number.NaN })).toThrow(HttpDefinitionError);
  expect(() => new SseStream({ heartbeatMs: Number.POSITIVE_INFINITY })).toThrow(
    HttpDefinitionError,
  );
  expect(() => new SseStream({ heartbeatMs: 2_147_483_648 })).toThrow(HttpDefinitionError);

  const stream = new SseStream({ heartbeatMs: 0 });
  stream.send({ id: "good", data: "ok" });
  expect(() => stream.send({ id: "bad\nid: injected", data: "x" })).toThrow(HttpDefinitionError);
  expect(() => stream.send({ id: "bad\rid", data: "x" })).toThrow(HttpDefinitionError);
  expect(() => stream.send({ id: "bad\0id", data: "x" })).toThrow(HttpDefinitionError);
  expect(() => stream.send({ event: "bad\nevent", data: "x" })).toThrow(HttpDefinitionError);
  expect(() => stream.send({ event: "bad\revent", data: "x" })).toThrow(HttpDefinitionError);
  expect(() => stream.send({ retry: -10, data: "x" })).toThrow(HttpDefinitionError);
  expect(() => stream.send({ retry: 1.5, data: "x" })).toThrow(HttpDefinitionError);
  expect(() => stream.send({ retry: Number.NaN, data: "x" })).toThrow(HttpDefinitionError);
  // 失败发送不能污染 lastEventId。
  expect(stream.lastEventId).toBe("good");

  // 多行注释、独立 \r 的 data 以及 data: undefined / 不可 JSON 化值都应安全成帧。
  stream.comment("line1\ndata: forged\revent: forged");
  stream.send({ retry: 0, data: "a\rb\r\nc\nd" });
  stream.send({ data: undefined });
  stream.send({ data: () => {} });
  stream.close();

  const text = await stream.toResponse().text();
  expect(text).toContain(": line1\n: data: forged\n: event: forged\n\n");
  expect(text).not.toContain("\ndata: forged\n");
  expect(text).not.toContain("\nevent: forged\n");
  expect(text).toContain("retry: 0\ndata: a\ndata: b\ndata: c\ndata: d\n\n");
  expect(text).toContain("data: \n\n");
});

test("SseStream isolates throwing onClose callbacks so framework cleanup still executes", () => {
  const stream = new SseStream({ heartbeatMs: 0 });
  let secondCalled = false;
  stream.onClose(() => {
    throw new Error("user callback boom");
  });
  stream.onClose(() => {
    secondCalled = true;
  });
  expect(() => stream.close()).not.toThrow();
  expect(secondCalled).toBe(true);
  expect(stream.closed).toBe(true);
});

test("SseStream.from unblocks backpressure and runs generator finally on close/cancel", async () => {
  // 场景 A：卡在背压等待时直接关闭流，必须立刻解除死锁并执行 generator finally。
  let finalizedBackpressure = false;
  async function* backpressureGen(): AsyncIterable<SseEvent> {
    try {
      yield { data: "one" };
      yield { data: "two" };
      yield { data: "three" };
    } finally {
      finalizedBackpressure = true;
    }
  }
  const streamA = SseStream.from(backpressureGen(), { heartbeatMs: 0 });
  // 等第一个 yield 进入 #backpressure()
  await Bun.sleep(10);
  streamA.close();
  for (let i = 0; i < 50 && !finalizedBackpressure; i++) await Bun.sleep(5);
  expect(finalizedBackpressure).toBe(true);

  // 场景 B：卡在 iterator.next() 时客户端取消 reader，必须立刻触发 iterator.return()。
  let returnCalled = false;
  const customIterable: AsyncIterable<SseEvent> = {
    [Symbol.asyncIterator]() {
      return {
        next() {
          return new Promise(() => {});
        },
        return() {
          returnCalled = true;
          return Promise.resolve({ value: undefined, done: true });
        },
      };
    },
  };
  const streamB = SseStream.from(customIterable, { heartbeatMs: 0 });
  const reader = streamB.toResponse().body!.getReader();
  await reader.read(); // 读掉初始注释
  await reader.cancel();
  for (let i = 0; i < 50 && !returnCalled; i++) await Bun.sleep(5);
  expect(returnCalled).toBe(true);
  expect(streamB.closed).toBe(true);
});

// ---------------------------------------------------------------------------
// 3. composeMiddleware：同步抛错捕获、重复 next() 拦截、空链直通
// ---------------------------------------------------------------------------

test("composeMiddleware catches synchronous throws and rejects duplicate next() calls", async () => {
  const terminal = async () => new Response("ok");
  expect(composeMiddleware([], terminal)).toBe(terminal);

  const trace: string[] = [];
  const catcher: HttpMiddleware = {
    async handle(_ctx, next) {
      trace.push("catcher:before");
      try {
        return await next();
      } catch (error) {
        trace.push(`caught:${(error as Error).message}`);
        return new Response("recovered", { status: 418 });
      }
    },
  };
  const syncThrower: HttpMiddleware = {
    handle() {
      trace.push("thrower");
      throw new Error("sync boom");
    },
  };

  const ctx = new RequestContext(
    new Request("http://localhost/test") as unknown as BunRequest,
    fakeRoute(),
    fakeModuleRef(),
  );
  const shortCircuit = new Response("cached");
  expect(composeMiddleware([{ handle: () => shortCircuit }], terminal)(ctx)).toBe(shortCircuit);
  const recovered = await composeMiddleware([catcher, syncThrower], terminal)(ctx);
  expect(recovered.status).toBe(418);
  expect(await recovered.text()).toBe("recovered");
  expect(trace).toEqual(["catcher:before", "thrower", "caught:sync boom"]);

  const doubleNext: HttpMiddleware = {
    async handle(_ctx, next) {
      await next();
      return next();
    },
  };
  await expect(composeMiddleware([doubleNext], terminal)(ctx)).rejects.toThrow(
    /next\(\) called multiple times/,
  );
});

// ---------------------------------------------------------------------------
// 4. RequestContext & HandlerInput 懒求值与监听清理
// ---------------------------------------------------------------------------

test("RequestContext fast query parsing, frozen EMPTY_PARAMS, and abort listener cleanup", () => {
  const req1 = new Request("http://localhost/users?a=1&b=2#ignored") as unknown as BunRequest;
  const ctx1 = new RequestContext(req1, fakeRoute(), fakeModuleRef());
  expect(Object.isFrozen(ctx1.params)).toBe(true);
  expect(ctx1.params).toBe(ctx1.params);
  expect(ctx1.query.get("a")).toBe("1");
  expect(ctx1.query.get("b")).toBe("2");

  const req2 = new Request("http://localhost/users#?not=query") as unknown as BunRequest;
  const ctx2 = new RequestContext(req2, fakeRoute(), fakeModuleRef());
  expect([...ctx2.query.entries()]).toEqual([]);

  const req3 = new Request("http://localhost/no-query") as unknown as BunRequest;
  const ctx3 = new RequestContext(req3, fakeRoute(), fakeModuleRef());
  expect([...ctx3.query.entries()]).toEqual([]);

  // 验证 dispose() 会移除 request.signal 的 abort 监听器。
  let added = 0;
  let removed = 0;
  const fakeSignal = {
    aborted: false,
    reason: undefined,
    addEventListener(_type: string, _fn: () => void) {
      added++;
    },
    removeEventListener(_type: string, _fn: () => void) {
      removed++;
    },
  } as unknown as AbortSignal;
  const reqWithSpy = {
    url: "http://localhost/s",
    headers: new Headers(),
    signal: fakeSignal,
  } as unknown as BunRequest;
  const ctx4 = new RequestContext(reqWithSpy, fakeRoute(), fakeModuleRef());
  void ctx4.signal;
  expect(added).toBe(1);
  expect(removed).toBe(0);
  ctx4.dispose();
  expect(removed).toBe(1);
});

test("HandlerInput keeps ctx.query lazy and only attaches body property when declared", () => {
  let queryAccessed = 0;
  const ctx = new RequestContext(
    new Request("http://localhost/x?k=v") as unknown as BunRequest,
    fakeRoute(),
    fakeModuleRef(),
  );
  Object.defineProperty(ctx, "query", {
    get() {
      queryAccessed++;
      return new URLSearchParams("k=v");
    },
  });

  const inputNoBody = createHandlerInput(ctx, { params: { id: 42 } });
  expect(inputNoBody).toBeInstanceOf(HandlerInput);
  // 构造 HandlerInput 不应触发 ctx.query！
  expect(queryAccessed).toBe(0);
  expect("body" in inputNoBody).toBe(false);
  expect(inputNoBody.params).toEqual({ id: 42 } as never);
  expect(queryAccessed).toBe(0);
  // 只有显式读取 input.query 时才触发。
  expect(inputNoBody.query.get("k")).toBe("v");
  expect(queryAccessed).toBe(1);
  // 原型方法不作为每实例闭包分配。
  expect(Object.hasOwn(inputNoBody, "json")).toBe(false);
  expect(inputNoBody.json({ ok: true }).status).toBe(200);

  const inputWithEmptyBody = createHandlerInput(ctx, { body: undefined });
  expect("body" in inputWithEmptyBody).toBe(true);
  expect((inputWithEmptyBody as { body?: unknown }).body).toBeUndefined();
});

// ---------------------------------------------------------------------------
// 5. ErrorFilter expose: false 日志与 isErrorFilterClass 守卫
// ---------------------------------------------------------------------------

test("ErrorFilter logs hidden HttpErrors (expose: false) and isErrorFilterClass checks prototype chain", async () => {
  const logged: unknown[] = [];
  const logger = createLogger({
    level: "error",
    console: {
      debug() {},
      info() {},
      warn() {},
      error(_msg: string, payload?: unknown) {
        logged.push(payload);
      },
    },
  });
  const filter = new ErrorFilter(logger);
  const ctx = { method: "GET", path: "/secret", route: fakeRoute() } as HttpContext;

  const exposed = await filter.handleError(new HttpError(400, "public msg"), ctx);
  expect(exposed.status).toBe(400);
  expect(logged).toHaveLength(0);

  const hidden = await filter.handleError(
    new HttpError(500, "db password leaked", { expose: false }),
    ctx,
  );
  expect(hidden.status).toBe(500);
  expect(await hidden.json()).toEqual({ statusCode: 500, message: "Internal Server Error" });
  expect(logged).toHaveLength(1);
  expect(logged[0]).toMatchObject({ event: "http.error.hidden", status: 500, path: "/secret" });

  class SubFilter extends ErrorFilter {}
  class DuckTyped {
    handleError() {
      return new Response("fake");
    }
  }
  expect(isErrorFilterClass(ErrorFilter)).toBe(true);
  expect(isErrorFilterClass(SubFilter)).toBe(true);
  expect(isErrorFilterClass(DuckTyped)).toBe(false);
  expect(isErrorFilterClass({ handleError: () => new Response("x") })).toBe(false);
});

// ---------------------------------------------------------------------------
// 6. TypeBox 预编译、兄弟字段无误报、安全整数路径段
// ---------------------------------------------------------------------------

test("TypeBox adapter avoids false-positive errors on convertible/default sibling fields and preserves unsafe integer keys", () => {
  const schema = Type.Object({
    id: Type.Integer({ minimum: 1 }),
    role: Type.String({ default: "user" }),
    name: Type.String({ minLength: 3 }),
  });
  const adapter = typebox(schema);
  const dummyContext = {
    source: "body" as const,
    request: new Request("http://localhost/") as unknown as BunRequest,
    route: fakeRoute(),
  };

  // id 可转为 42、role 有默认值 "user"，仅 name 不合规 -> 只应报告 /name 错误！
  const failed = adapter.validate({ id: "42", name: "a" }, dummyContext);
  expect("issues" in failed && failed.issues).toBeTruthy();
  const issues = (failed as { issues: readonly { path?: readonly unknown[]; message: string }[] })
    .issues;
  expect(issues.map((i) => i.path)).toEqual([["name"]]);

  const ok = adapter.validate({ id: "42", name: "Ada" }, dummyContext);
  expect(ok).toEqual({ value: { id: 42, role: "user", name: "Ada" } });

  // 超过 MAX_SAFE_INTEGER 的数字键应保留为字符串，避免精度丢失；数组索引安全整数转为数字。
  const bigKey = "9007199254740993";
  const bigKeySchema = Type.Object({
    [bigKey]: Type.Number(),
    items: Type.Array(Type.Integer()),
  });
  const bigAdapter = typebox(bigKeySchema);
  const bigRes = bigAdapter.validate({ [bigKey]: "bad", items: [1, "bad"] }, dummyContext) as {
    issues: readonly { path?: readonly unknown[] }[];
  };
  expect(bigRes.issues.map((i) => i.path)).toContainEqual([bigKey]);
  expect(bigRes.issues.map((i) => i.path)).toContainEqual(["items", 1]);
});

// ---------------------------------------------------------------------------
// 7. validateRouteInput：Valibot PII 脱敏、null 原型 headers、bodyUsed 500、空 JSON、非法 adapter 返回值
// ---------------------------------------------------------------------------

test("validateRouteInput sanitizes Valibot issues without leaking raw payloads or non-JSON fields", async () => {
  const loginSchema = v.object({
    password: v.pipe(v.string(), v.minLength(20)),
  });
  const req = new Request("http://localhost/login", {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify({ password: "my-secret-pw" }),
  }) as unknown as BunRequest;
  const ctx = new RequestContext(req, fakeRoute({ method: "POST" }), fakeModuleRef());

  let caught: unknown;
  try {
    await validateRouteInput({ body: loginSchema }, ctx);
  } catch (error) {
    caught = error;
  }
  expect(caught).toBeInstanceOf(HttpValidationError);
  const validation = caught as HttpValidationError;
  expect(validation.issues).toHaveLength(1);
  const [issue] = validation.issues;
  expect(Object.keys(issue!).sort()).toEqual(["message", "path", "source"]);
  expect(issue!.source).toBe("body");
  expect(issue!.path).toEqual(["password"]);
  // 原始敏感密码绝对不能出现在错误响应序列化结果中。
  expect(JSON.stringify(validation.details)).not.toContain("my-secret-pw");

  // 含 BigInt / 循环引用的自定义 Standard Schema issue 也必须安全裁剪。
  const cyclic: Record<string, unknown> = { big: 10n };
  cyclic.self = cyclic;
  const dirtySchema: StandardSchemaV1 = {
    "~standard": {
      version: 1,
      vendor: "dirty",
      validate: () => ({
        issues: [
          {
            message: "bad field",
            path: [{ key: "nested" }, 0, Symbol("sym")],
            input: cyclic,
            extra: 42n,
          } as never,
        ],
      }),
    },
  };
  let dirtyError: unknown;
  try {
    await validateRouteInput({ query: dirtySchema }, ctx);
  } catch (error) {
    dirtyError = error;
  }
  expect(dirtyError).toBeInstanceOf(HttpValidationError);
  expect(() => JSON.stringify((dirtyError as HttpValidationError).details)).not.toThrow();
  expect((dirtyError as HttpValidationError).issues).toEqual([
    { source: "query", path: ["nested", 0, "sym"], message: "bad field" },
  ]);
});

test("validateRouteInput guards null-proto headers, consumed bodyUsed (500), empty JSON, and invalid adapter return", async () => {
  // headers 传给 schema 时应为 null 原型对象。
  let receivedHeadersProto: unknown = "unset";
  const inspectHeaders = createSchemaAdapter((value) => {
    receivedHeadersProto = Object.getPrototypeOf(value);
    return { value };
  });
  const headerCtx = new RequestContext(
    new Request("http://localhost/", { headers: { "x-k": "v" } }) as unknown as BunRequest,
    fakeRoute(),
    fakeModuleRef(),
  );
  await validateRouteInput({ headers: inspectHeaders }, headerCtx);
  expect(receivedHeadersProto).toBeNull();

  // bodyUsed === true 时应抛 500 HttpError(expose: false)，而不是 400 HttpValidationError。
  const consumedReq = new Request("http://localhost/", {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify({ a: 1 }),
  }) as unknown as BunRequest;
  await consumedReq.text();
  expect(consumedReq.bodyUsed).toBe(true);
  const consumedCtx = new RequestContext(
    consumedReq,
    fakeRoute({ method: "POST" }),
    fakeModuleRef(),
  );
  const passBody = createSchemaAdapter((value) => ({ value }));
  let bodyUsedErr: unknown;
  try {
    await validateRouteInput({ body: passBody }, consumedCtx);
  } catch (error) {
    bodyUsedErr = error;
  }
  expect(bodyUsedErr).toBeInstanceOf(HttpError);
  expect(bodyUsedErr).not.toBeInstanceOf(HttpValidationError);
  expect((bodyUsedErr as HttpError).status).toBe(500);
  expect((bodyUsedErr as HttpError).expose).toBe(false);

  // 空 JSON body（含仅空白字符）与带空格的 content-length: " 0 " 均应平稳解码为 undefined。
  const emptyJsonReq = new Request("http://localhost/", {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: "   ",
  }) as unknown as BunRequest;
  const emptyResult = await validateRouteInput(
    { body: passBody },
    new RequestContext(emptyJsonReq, fakeRoute({ method: "POST" }), fakeModuleRef()),
  );
  expect(emptyResult.body).toBeUndefined();

  // transfer-encoding 存在时不能被 content-length: 0 误短路。
  const chunkedReq = new Request("http://localhost/", {
    method: "POST",
    headers: {
      "content-type": "application/json",
      "content-length": "0",
      "transfer-encoding": "chunked",
    },
    body: JSON.stringify({ ok: true }),
  }) as unknown as BunRequest;
  const chunkedResult = await validateRouteInput(
    { body: passBody },
    new RequestContext(chunkedReq, fakeRoute({ method: "POST" }), fakeModuleRef()),
  );
  expect(chunkedResult.body).toEqual({ ok: true });

  // 非法 adapter 返回 null 时抛 500 HttpError 而不是 raw TypeError。
  const buggyAdapter = createSchemaAdapter(() => null as never);
  let buggyErr: unknown;
  try {
    await validateRouteInput({ query: buggyAdapter }, headerCtx);
  } catch (error) {
    buggyErr = error;
  }
  expect(buggyErr).toBeInstanceOf(HttpError);
  expect((buggyErr as HttpError).status).toBe(500);
  expect((buggyErr as HttpError).expose).toBe(false);
});

// ---------------------------------------------------------------------------
// 8. 元数据归一化、原型 getter 安全、defineController 可选 context、responses 守卫、HttpModule 校验
// ---------------------------------------------------------------------------

test("normalizePrefix and joinRoutePath collapse redundant slashes and keep root /", () => {
  expect(normalizePrefix("")).toBe("/");
  expect(normalizePrefix("/")).toBe("/");
  expect(normalizePrefix("///")).toBe("/");
  expect(normalizePrefix("api//v1///")).toBe("/api/v1");
  expect(joinRoutePath("///", "/")).toBe("/");
  expect(joinRoutePath("///", "///")).toBe("/");
  expect(joinRoutePath("api//v1/", "//users///")).toBe("/api/v1/users");
});

test("describeController, defineController, and discoverGateway never invoke prototype getters", () => {
  @Controller("/safe")
  class GetterController {
    get explosive(): string {
      throw new Error("getter must not be called");
    }

    @Get("/ok")
    ok() {
      return "ok";
    }
  }
  const routes = describeController(GetterController, { moduleName: "Safe" });
  expect(routes).toHaveLength(1);
  expect(routes[0]?.path).toBe("/safe/ok");

  // defineController 可不传第二个 ClassDecoratorContext 参数直接调用，且不触发 getter。
  class ExplicitWithGetter {
    get explosive(): string {
      throw new Error("getter must not be called");
    }

    ping() {
      return "pong";
    }
  }
  defineController({
    path: "/explicit-direct",
    routes: [{ method: "GET", path: "/ping", handler: "ping" }],
  })(ExplicitWithGetter);
  expect(describeController(ExplicitWithGetter)[0]?.path).toBe("/explicit-direct/ping");

  // 将 getter 名当作 handler 传入应报错而不触发 getter。
  class GetterAsHandler {
    get explosive(): () => string {
      throw new Error("getter must not be called");
    }
  }
  expect(() =>
    defineController({
      path: "/bad",
      routes: [{ method: "GET", path: "/", handler: "explosive" }],
    })(GetterAsHandler),
  ).toThrow(HttpDefinitionError);

  @WebSocket("/ws-safe")
  class GetterGateway {
    get explosive(): string {
      throw new Error("gateway getter must not be called");
    }

    @OnOpen()
    open() {}
  }
  const gw = discoverGateway(new GetterGateway(), "GetterGateway", fakeModuleRef(), "Safe");
  expect(gw.path).toBe("/ws-safe");
});

test("WebSocket decorators reject symbol method names and SocketRuntime creates AbortController lazily", async () => {
  expect(() =>
    OnOpen()(() => {}, { name: Symbol("sym") } as unknown as ClassMethodDecoratorContext),
  ).toThrow(HttpDefinitionError);
  expect(() =>
    OnMessage()(() => {}, { name: Symbol("sym") } as unknown as ClassMethodDecoratorContext),
  ).toThrow(HttpDefinitionError);

  const fakeWs = {
    data: { gateway: { name: "G", path: "/g", moduleRef: fakeModuleRef(), moduleName: "M" } },
    send() {},
    close() {},
  } as unknown as ServerWebSocket<GatewaySocketData>;
  const runtime = createSocketRuntime(fakeWs);
  // 销毁后再首次访问 signal，也必须返回已中止的 AbortSignal。
  await runtime.dispose();
  expect(runtime.signal.aborted).toBe(true);
});

test("assertRouteSchemas rejects arrays and normalizeResult guards 204/304 & non-JSON values", async () => {
  expect(() => assertRouteSchemas([] as never)).toThrow(HttpDefinitionError);

  const prepared = prepareResponseHeaders({ "x-static": "1" });
  const r204 = normalizeResult({ ignored: true }, prepared, 204, 200);
  expect(r204.status).toBe(204);
  expect(r204.body).toBeNull();
  expect(r204.headers.get("x-static")).toBe("1");

  const r304 = normalizeResult("ignored", prepared, 304, 200);
  expect(r304.status).toBe(304);
  expect(r304.body).toBeNull();
  expect(r304.headers.get("x-static")).toBe("1");

  const rJson = normalizeResult({ ok: true }, prepared, undefined, 200);
  expect(rJson.headers.get("content-type")).toContain("application/json");
  expect(rJson.headers.get("x-static")).toBe("1");
  expect(await rJson.json()).toEqual({ ok: true });

  expect(() => normalizeResult(Symbol("x") as never)).toThrow(HttpError);
  expect(() => normalizeResult((() => {}) as never)).toThrow(HttpError);
});

test("HttpServer validates server.port, detects structural route collisions, and HttpModule validates options", async () => {
  const logger = createLogger({ level: "silent" });
  const registry = {} as ModuleRegistry;
  expect(() => new HttpServer({ server: { port: -1 } }, registry, logger)).toThrow(
    HttpDefinitionError,
  );
  expect(() => new HttpServer({ server: { port: 70_000 } }, registry, logger)).toThrow(
    HttpDefinitionError,
  );
  expect(() => new HttpServer({ server: { port: 1.5 } }, registry, logger)).toThrow(
    HttpDefinitionError,
  );

  expect(() => HttpModule.forRoot(null as never)).toThrow(HttpDefinitionError);
  expect(() => HttpModule.forRoot([] as never)).toThrow(HttpDefinitionError);

  // forRootAsync 返回非对象应在 init 阶段失败，返回 undefined 回退为 {}。
  const badAsyncApp = createApp({
    name: "Root",
    imports: [HttpModule.forRootAsync({ useFactory: async () => "invalid" as never })],
  });
  await expect(badAsyncApp.init()).rejects.toThrow();
  await badAsyncApp.close();

  const undefAsyncApp = createApp({
    name: "Root",
    imports: [HttpModule.forRootAsync({ useFactory: async () => undefined as never })],
  });
  await undefAsyncApp.init();
  expect(undefAsyncApp.get(HttpServer)).toBeInstanceOf(HttpServer);
  await undefAsyncApp.close();

  // 参数化路由结构冲突（GET /users/:id vs GET /users/:userId）在 Bun.serve 之前即被拦截。
  @Controller("/users")
  class ParamCollisionController {
    @Get("/:id")
    byId() {
      return "a";
    }

    @Get("/:userId")
    byUserId() {
      return "b";
    }
  }
  localMetadata(ParamCollisionController);

  @Module({ providers: [ParamCollisionController] })
  class UsersFeatureModule {}

  const collisionApp = createApp({
    name: "Root",
    imports: [UsersFeatureModule, HttpModule.forRoot({ server: { port: 0 } })],
  });
  await collisionApp.init();
  let startError: unknown;
  try {
    await collisionApp.start();
  } catch (cause) {
    startError = cause;
  }
  expect(startError).toBeDefined();
  let cur: unknown = startError;
  let found: HttpDefinitionError | undefined;
  while (cur && typeof cur === "object") {
    if (cur instanceof HttpDefinitionError) {
      found = cur;
      break;
    }
    cur = (cur as { cause?: unknown }).cause;
  }
  expect(found).toBeInstanceOf(HttpDefinitionError);
  expect(found!.message).toMatch(
    /Route collision: GET \/users\/:userId conflicts with GET \/users\/:id/,
  );
  await collisionApp.close();
});

test("RequestTracker supports multiple concurrent waitForIdle waiters and idempotent finish", async () => {
  const tracker = new RequestTracker<{ abort(): void }>();
  const req = { abort() {} };
  expect(tracker.begin(req)).toBe(true);
  let resolved = 0;
  const p1 = tracker.waitForIdle().then(() => {
    resolved++;
  });
  const p2 = tracker.waitForIdle().then(() => {
    resolved++;
  });
  tracker.finish(req);
  tracker.finish(req); // 幂等
  await Promise.all([p1, p2]);
  expect(resolved).toBe(2);
  expect(tracker.size).toBe(0);
});

test("serve cleans up initialized singletons and signal handlers when listen fails on invalid port", async () => {
  const { serve, HttpFactory } = await import("../index.ts");
  let destroyed = false;
  class TrackedSingleton {
    static readonly inject = [] as const;
    onModuleDestroy(): void {
      destroyed = true;
    }
  }
  const sigintBefore = process.listenerCount("SIGINT");
  const sigtermBefore = process.listenerCount("SIGTERM");
  const feature = defineModule({ name: "TrackedUnit", providers: [TrackedSingleton] });
  const rootModule = defineModule({
    name: "Root",
    imports: [feature, HttpModule.forRoot({ server: { port: 0 } })],
  });

  await expect(serve(rootModule, { port: 70_000, signals: true })).rejects.toBeInstanceOf(
    HttpDefinitionError,
  );
  expect(destroyed).toBe(true);
  expect(process.listenerCount("SIGINT")).toBe(sigintBefore);
  expect(process.listenerCount("SIGTERM")).toBe(sigtermBefore);

  // HttpFactory.close() 在 listen() 的 bootstrap 阶段触发失败时不会死锁，也不会缓存不可恢复错误。
  const entered = Promise.withResolvers<void>();
  const release = Promise.withResolvers<void>();
  class FailingBootstrap {
    static readonly inject = [] as const;
    async onApplicationBootstrap(): Promise<void> {
      entered.resolve();
      await release.promise;
      throw new Error("bootstrap abort");
    }
  }
  const slowFeature = defineModule({ name: "SlowBoot", providers: [FailingBootstrap] });
  const app = await HttpFactory.create(
    defineModule({
      name: "Root",
      imports: [slowFeature, HttpModule.forRoot({ server: { port: 0 } })],
    }),
  );
  const listenPromise = app.listen();
  await entered.promise;
  expect(app.state).toBe("starting");
  const closePromise = app.close();
  release.resolve();
  await expect(listenPromise).rejects.toThrow("bootstrap abort");
  await closePromise;
  expect(app.state).toBe("stopped");
});

test("typebox handles root-level errors, Transform decode failures, and non-cloneable inputs", async () => {
  const { Type } = await import("@sinclair/typebox");
  const { typebox } = await import("../src/validation/typebox.ts");

  const schemaCtx = {
    source: "body" as const,
    request: new Request("http://localhost/t") as unknown as BunRequest,
    route: fakeRoute(),
  };
  // 根级别标量错误（error.path === ""）
  const numAdapter = typebox(Type.Number());
  const numRes = numAdapter.validate("not-a-number", schemaCtx);
  expect("issues" in numRes && numRes.issues?.[0]?.path).toBeUndefined();

  // Type.Transform Decode 抛出异常
  const failingTransform = typebox(
    Type.Transform(Type.String())
      .Decode(() => {
        throw new Error("decode boom");
      })
      .Encode((v: string) => v),
  );
  const decodeRes = failingTransform.validate("ok", schemaCtx);
  expect("issues" in decodeRes && decodeRes.issues?.[0]?.message).toBe("decode boom");

  // 不可 Clone / 构造期间抛错的输入
  const cyclic: Record<string, unknown> = {};
  Object.defineProperty(cyclic, "bad", {
    enumerable: true,
    get() {
      throw new Error("getter exploded");
    },
  });
  const objAdapter = typebox(Type.Object({ bad: Type.String() }));
  const prepRes = objAdapter.validate(cyclic, schemaCtx);
  expect("issues" in prepRes && prepRes.issues?.[0]?.message).toBe("getter exploded");
});
