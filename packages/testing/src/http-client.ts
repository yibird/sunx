import { TestingAssertionError, TestingConfigurationError } from "./errors.ts";

/** 解析后的单条 `Set-Cookie` 记录。 */
export interface ParsedSetCookie {
  readonly name: string;
  readonly value: string;
  readonly expires?: Date;
  readonly maxAge?: number;
  readonly path?: string;
  readonly domain?: string;
  readonly secure?: boolean;
  readonly httpOnly?: boolean;
  readonly sameSite?: string;
  readonly raw: string;
}

/** 封装后的缓冲 HTTP 响应对象（可多次读取 `text` / `json()` / `body`）。 */
export interface TestResponse {
  readonly status: number;
  readonly statusText: string;
  readonly ok: boolean;
  readonly headers: Headers;
  readonly raw: Response;
  readonly text: string;
  readonly body: Uint8Array;
  readonly cookies: readonly ParsedSetCookie[];
  json<T = any>(): T;
}

/** 支持传递给 `request(target)` 的应用或处理函数目标。 */
export type RequestTarget =
  | { inject(input: any): Promise<Response> }
  | { fetch(request: Request): Response | Promise<Response> }
  | ((request: Request) => Response | Promise<Response>)
  | string;

type AssertionFn = (res: TestResponse) => unknown | Promise<unknown>;

function parseSetCookieLine(line: string): ParsedSetCookie | undefined {
  const parts = line.split(";");
  const pair = parts[0]?.trim();
  if (!pair) return undefined;
  const eq = pair.indexOf("=");
  if (eq <= 0) return undefined;
  const name = pair.slice(0, eq).trim();
  const value = pair.slice(eq + 1).trim();
  let expires: Date | undefined;
  let maxAge: number | undefined;
  let path: string | undefined;
  let domain: string | undefined;
  let secure = false;
  let httpOnly = false;
  let sameSite: string | undefined;

  for (let i = 1; i < parts.length; i++) {
    const attr = parts[i]!.trim();
    if (!attr) continue;
    const idx = attr.indexOf("=");
    const key = (idx === -1 ? attr : attr.slice(0, idx)).trim().toLowerCase();
    const val = idx === -1 ? "" : attr.slice(idx + 1).trim();
    if (key === "max-age") {
      const parsed = Number(val);
      if (Number.isFinite(parsed)) maxAge = parsed;
    } else if (key === "expires") {
      const parsed = new Date(val);
      if (!Number.isNaN(parsed.getTime())) expires = parsed;
    } else if (key === "path") {
      path = val;
    } else if (key === "domain") {
      domain = val;
    } else if (key === "secure") {
      secure = true;
    } else if (key === "httponly") {
      httpOnly = true;
    } else if (key === "samesite") {
      sameSite = val;
    }
  }

  return {
    name,
    value,
    ...(expires ? { expires } : {}),
    ...(maxAge !== undefined ? { maxAge } : {}),
    ...(path !== undefined ? { path } : {}),
    ...(domain !== undefined ? { domain } : {}),
    ...(secure ? { secure } : {}),
    ...(httpOnly ? { httpOnly } : {}),
    ...(sameSite !== undefined ? { sameSite } : {}),
    raw: line,
  };
}

function getSetCookieLines(headers: Headers): string[] {
  const fn = (headers as { getSetCookie?: () => string[] }).getSetCookie;
  if (typeof fn === "function") {
    return fn.call(headers);
  }
  const single = headers.get("set-cookie");
  return single ? [single] : [];
}

function deepEqual(actual: unknown, expected: unknown): boolean {
  if (Object.is(actual, expected)) return true;
  if (typeof actual !== typeof expected || actual === null || expected === null) return false;
  if (actual instanceof Date && expected instanceof Date) {
    return actual.getTime() === expected.getTime();
  }
  if (Array.isArray(actual) || Array.isArray(expected)) {
    if (!Array.isArray(actual) || !Array.isArray(expected) || actual.length !== expected.length) {
      return false;
    }
    for (let i = 0; i < actual.length; i++) {
      if (!deepEqual(actual[i], expected[i])) return false;
    }
    return true;
  }
  if (typeof actual === "object" && typeof expected === "object") {
    const aKeys = Object.keys(actual as Record<string, unknown>);
    const eKeys = Object.keys(expected as Record<string, unknown>);
    if (aKeys.length !== eKeys.length) return false;
    for (const key of eKeys) {
      if (!Object.hasOwn(actual as object, key)) return false;
      if (
        !deepEqual(
          (actual as Record<string, unknown>)[key],
          (expected as Record<string, unknown>)[key],
        )
      ) {
        return false;
      }
    }
    return true;
  }
  return false;
}

function previewBody(text: string, maxLen = 240): string {
  if (text.length <= maxLen) return text;
  return `${text.slice(0, maxLen)}…`;
}

function parseQueryParams(
  input:
    | Readonly<Record<string, string | number | boolean | readonly string[] | undefined>>
    | URLSearchParams,
): URLSearchParams {
  if (input instanceof URLSearchParams) return new URLSearchParams(input);
  const params = new URLSearchParams();
  for (const [key, value] of Object.entries(input)) {
    if (value === undefined) continue;
    if (Array.isArray(value)) {
      for (const item of value) params.append(key, String(item));
    } else {
      params.set(key, String(value));
    }
  }
  return params;
}

function isPlainJsonBody(value: unknown): boolean {
  if (value === undefined) return false;
  if (value === null) return true;
  if (typeof value === "string") return false;
  if (value instanceof ArrayBuffer || ArrayBuffer.isView(value)) return false;
  if (typeof SharedArrayBuffer !== "undefined" && value instanceof SharedArrayBuffer) return false;
  if (value instanceof Blob || value instanceof FormData || value instanceof URLSearchParams) {
    return false;
  }
  if (value instanceof ReadableStream) return false;
  return typeof value === "object" || typeof value === "number" || typeof value === "boolean";
}

function mergeCookieHeader(
  existing: string | null,
  entries: ReadonlyMap<string, string>,
): string | undefined {
  const merged = new Map<string, string>();
  if (existing) {
    for (const segment of existing.split(";")) {
      const trimmed = segment.trim();
      const eq = trimmed.indexOf("=");
      if (eq > 0) {
        merged.set(trimmed.slice(0, eq).trim(), trimmed.slice(eq + 1).trim());
      }
    }
  }
  for (const [name, value] of entries) {
    merged.set(name, value);
  }
  if (merged.size === 0) return undefined;
  return [...merged.entries()].map(([k, v]) => `${k}=${v}`).join("; ");
}

function resolveFullUrl(target: RequestTarget, path: string, query?: URLSearchParams): string {
  const isAbsolute = /^https?:\/\//i.test(path);
  let url: URL;
  if (isAbsolute) {
    url = new URL(path);
  } else if (typeof target === "string") {
    const base = target.endsWith("/") ? target : `${target}/`;
    const rel = path.startsWith("/") ? path.slice(1) : path;
    url = new URL(rel, base);
  } else {
    const normalized = path.startsWith("/") ? path : `/${path}`;
    url = new URL(normalized, "http://127.0.0.1");
  }
  if (query) {
    for (const [k, v] of query.entries()) {
      url.searchParams.append(k, v);
    }
  }
  return url.toString();
}

async function bufferResponse(raw: Response): Promise<TestResponse> {
  const arrayBuffer = await raw.arrayBuffer();
  const body = new Uint8Array(arrayBuffer);
  const text = new TextDecoder().decode(body);
  const cookies: ParsedSetCookie[] = [];
  for (const line of getSetCookieLines(raw.headers)) {
    const parsed = parseSetCookieLine(line);
    if (parsed) cookies.push(parsed);
  }
  let hasParsedJson = false;
  let parsedJson: unknown;
  const json = <T = any>(): T => {
    if (!hasParsedJson) {
      try {
        parsedJson = text.length === 0 ? undefined : JSON.parse(text);
      } catch (cause) {
        throw new TestingAssertionError(
          `Expected valid JSON response body (status ${raw.status}), received: ${previewBody(text)}`,
          { cause, expected: "valid JSON", actual: previewBody(text) },
        );
      }
      hasParsedJson = true;
    }
    return parsedJson as T;
  };
  return {
    status: raw.status,
    statusText: raw.statusText,
    ok: raw.ok,
    headers: raw.headers,
    raw,
    text,
    body,
    cookies,
    json,
  };
}

/** 链式 HTTP 测试请求（实现 `PromiseLike<TestResponse>`，支持直接 `await`）。 */
export class TestRequest implements PromiseLike<TestResponse> {
  readonly #target: RequestTarget;
  readonly #method: string;
  readonly #path: string;
  readonly #query = new URLSearchParams();
  readonly #headers = new Headers();
  readonly #cookies = new Map<string, string>();
  readonly #assertions: AssertionFn[] = [];
  readonly #onResponse?: (res: TestResponse) => void;
  #body: unknown = undefined;
  #hasBody = false;
  #remoteAddress: string | undefined;
  #signal: AbortSignal | undefined;
  #execution: Promise<TestResponse> | undefined;

  constructor(
    target: RequestTarget,
    method: string,
    path: string,
    options?: {
      readonly defaultHeaders?: Headers;
      readonly defaultCookies?: ReadonlyMap<string, string>;
      readonly onResponse?: (res: TestResponse) => void;
    },
  ) {
    this.#target = target;
    this.#method = method.toUpperCase();
    this.#path = path;
    this.#onResponse = options?.onResponse;
    if (options?.defaultHeaders) {
      options.defaultHeaders.forEach((value, key) => {
        this.#headers.set(key, value);
      });
    }
    if (options?.defaultCookies) {
      for (const [k, v] of options.defaultCookies) {
        this.#cookies.set(k, v);
      }
    }
  }

  /** 追加 URL 查询参数。 */
  query(
    params:
      | Readonly<Record<string, string | number | boolean | readonly string[] | undefined>>
      | URLSearchParams,
  ): this {
    const parsed = parseQueryParams(params);
    for (const [k, v] of parsed.entries()) {
      this.#query.append(k, v);
    }
    return this;
  }

  /** 设置单个请求头。 */
  set(name: string, value: string): this {
    this.#headers.set(name, value);
    return this;
  }

  /** 批量设置请求头。 */
  headers(init: HeadersInit): this {
    new Headers(init).forEach((value, key) => {
      this.#headers.set(key, value);
    });
    return this;
  }

  /** 设置 `Authorization: Bearer <token>`。 */
  bearer(token: string): this {
    this.#headers.set("authorization", `Bearer ${token}`);
    return this;
  }

  /** 设置 `Authorization: Basic ...`（按 UTF-8 编码，兼容非 Latin1 字符）。 */
  basicAuth(username: string, password: string): this {
    const encoded = Buffer.from(`${username}:${password}`, "utf8").toString("base64");
    this.#headers.set("authorization", `Basic ${encoded}`);
    return this;
  }

  /** 设置单个 Cookie。 */
  cookie(name: string, value: string): this {
    this.#cookies.set(name, value);
    return this;
  }

  /** 批量设置 Cookie。 */
  cookies(map: Readonly<Record<string, string>>): this {
    for (const [k, v] of Object.entries(map)) {
      this.#cookies.set(k, v);
    }
    return this;
  }

  /** 设置 `Content-Type`。 */
  type(contentType: string): this {
    this.#headers.set("content-type", contentType);
    return this;
  }

  /** 设置 `Accept`。 */
  accept(contentType: string): this {
    this.#headers.set("accept", contentType);
    return this;
  }

  /** 设置请求体；普通对象/数组自动 JSON 序列化并补充 `content-type: application/json`。 */
  send(body: unknown): this {
    this.#body = body;
    this.#hasBody = true;
    return this;
  }

  /** 模拟对端 IP（仅在 `app.inject()` 内存模式有效）。 */
  remoteAddress(ip: string): this {
    this.#remoteAddress = ip;
    return this;
  }

  /** 绑定请求取消信号。 */
  signal(abortSignal: AbortSignal): this {
    this.#signal = abortSignal;
    return this;
  }

  /** 通用断言：状态码（及可选响应体）、响应头匹配或自定义断言回调。 */
  expect(status: number, body?: unknown): this;
  expect(header: string, value: string | RegExp): this;
  expect(fn: AssertionFn): this;
  expect(arg1: number | string | AssertionFn, arg2?: unknown): this {
    if (typeof arg1 === "function") {
      this.#assertions.push(arg1);
      return this;
    }
    if (typeof arg1 === "number") {
      this.expectStatus(arg1);
      if (arg2 !== undefined) {
        if (typeof arg2 === "string" || arg2 instanceof RegExp) {
          this.expectText(arg2);
        } else {
          this.expectJson(arg2);
        }
      }
      return this;
    }
    return this.expectHeader(arg1, arg2 as string | RegExp | undefined);
  }

  /** 断言 HTTP 状态码。 */
  expectStatus(status: number): this {
    this.#assertions.push((res) => {
      if (res.status !== status) {
        throw new TestingAssertionError(
          `Expected HTTP status ${status}, but received ${res.status} (${this.#method} ${this.#path}). Body: ${previewBody(res.text)}`,
          { expected: status, actual: res.status },
        );
      }
    });
    return this;
  }

  /** 断言响应头存在且匹配（对 `set-cookie` 逐条匹配）。 */
  expectHeader(name: string, value?: string | RegExp): this {
    const lower = name.toLowerCase();
    this.#assertions.push((res) => {
      if (lower === "set-cookie") {
        const lines = getSetCookieLines(res.headers);
        if (lines.length === 0) {
          throw new TestingAssertionError(
            `Expected response header "set-cookie" to be present, but none was sent.`,
            { expected: value ?? "<present>", actual: undefined },
          );
        }
        if (value === undefined) return;
        const matched =
          value instanceof RegExp
            ? lines.some((line) => value.test(line))
            : lines.some((line) => line === value || line.includes(value));
        if (!matched) {
          throw new TestingAssertionError(
            `Expected "set-cookie" to match ${String(value)}, received: ${JSON.stringify(lines)}`,
            { expected: value, actual: lines },
          );
        }
        return;
      }
      const actual = res.headers.get(name);
      if (actual === null) {
        throw new TestingAssertionError(
          `Expected response header "${name}" to be present, but it was missing.`,
          { expected: value ?? "<present>", actual: null },
        );
      }
      if (value === undefined) return;
      const matched = value instanceof RegExp ? value.test(actual) : actual === value;
      if (!matched) {
        throw new TestingAssertionError(
          `Expected response header "${name}" to match ${String(value)}, but received "${actual}".`,
          { expected: value, actual },
        );
      }
    });
    return this;
  }

  /** 断言 JSON 响应体深度相等或满足断言函数。 */
  expectJson<T = any>(expectedOrAssert: T | ((json: T) => void | Promise<void>)): this {
    this.#assertions.push(async (res) => {
      const actual = res.json<T>();
      if (typeof expectedOrAssert === "function") {
        await (expectedOrAssert as (json: T) => void | Promise<void>)(actual);
        return;
      }
      if (!deepEqual(actual, expectedOrAssert)) {
        throw new TestingAssertionError(
          `Expected JSON body ${JSON.stringify(expectedOrAssert)}, but received ${previewBody(JSON.stringify(actual))} (status ${res.status}).`,
          { expected: expectedOrAssert, actual },
        );
      }
    });
    return this;
  }

  /** 断言文本响应体完全匹配或命中正则。 */
  expectText(expected: string | RegExp): this {
    this.#assertions.push((res) => {
      const ok = expected instanceof RegExp ? expected.test(res.text) : res.text === expected;
      if (!ok) {
        throw new TestingAssertionError(
          `Expected response text to match ${String(expected)}, but received "${previewBody(res.text)}" (status ${res.status}).`,
          { expected, actual: res.text },
        );
      }
    });
    return this;
  }

  /** 断言响应 `Set-Cookie` 包含指定 Cookie（可选精确值或正则匹配）。 */
  expectCookie(name: string, value?: string | RegExp): this {
    this.#assertions.push((res) => {
      const cookie = res.cookies.find((item) => item.name === name);
      if (!cookie) {
        throw new TestingAssertionError(
          `Expected Set-Cookie "${name}" to be present, received cookies: [${res.cookies.map((c) => c.name).join(", ")}].`,
          { expected: name, actual: res.cookies.map((c) => c.name) },
        );
      }
      if (value === undefined) return;
      const ok = value instanceof RegExp ? value.test(cookie.value) : cookie.value === value;
      if (!ok) {
        throw new TestingAssertionError(
          `Expected Set-Cookie "${name}" value to match ${String(value)}, but received "${cookie.value}".`,
          { expected: value, actual: cookie.value },
        );
      }
    });
    return this;
  }

  /** 执行请求并运行全部链式断言。 */
  async end(): Promise<TestResponse> {
    if (!this.#execution) {
      this.#execution = this.#run();
    }
    return this.#execution;
  }

  // eslint-disable-next-line unicorn/no-thenable -- TestRequest intentionally implements PromiseLike like SuperTest
  then<TResult1 = TestResponse, TResult2 = never>(
    onfulfilled?: ((value: TestResponse) => TResult1 | PromiseLike<TResult1>) | null,
    onrejected?: ((reason: any) => TResult2 | PromiseLike<TResult2>) | null,
  ): Promise<TResult1 | TResult2> {
    return this.end().then(onfulfilled, onrejected);
  }

  async #run(): Promise<TestResponse> {
    const headers = new Headers(this.#headers);
    const cookieHeader = mergeCookieHeader(headers.get("cookie"), this.#cookies);
    if (cookieHeader !== undefined) {
      headers.set("cookie", cookieHeader);
    }

    const payload: unknown = this.#body;
    const isJson = this.#hasBody && isPlainJsonBody(payload);
    if (isJson && !headers.has("content-type")) {
      headers.set("content-type", "application/json");
    }

    const fullUrl = resolveFullUrl(this.#target, this.#path, this.#query);
    let raw: Response;

    if (typeof this.#target === "string") {
      raw = await fetch(fullUrl, {
        method: this.#method,
        headers,
        body: this.#hasBody
          ? isJson
            ? JSON.stringify(payload)
            : (payload as BodyInit)
          : undefined,
        signal: this.#signal,
      });
    } else if (typeof this.#target === "function") {
      const req = new Request(fullUrl, {
        method: this.#method,
        headers,
        body: this.#hasBody
          ? isJson
            ? JSON.stringify(payload)
            : (payload as BodyInit)
          : undefined,
        signal: this.#signal,
      });
      raw = await this.#target(req);
    } else if ("inject" in this.#target && typeof this.#target.inject === "function") {
      const opts: Record<string, unknown> = {
        method: this.#method,
        url: fullUrl,
        headers,
      };
      if (this.#hasBody) {
        if (isJson) {
          opts.json = payload;
        } else {
          opts.body = payload;
        }
      }
      if (this.#remoteAddress !== undefined) opts.remoteAddress = this.#remoteAddress;
      if (this.#signal !== undefined) opts.signal = this.#signal;
      raw = await this.#target.inject(opts);
    } else if ("fetch" in this.#target && typeof this.#target.fetch === "function") {
      const req = new Request(fullUrl, {
        method: this.#method,
        headers,
        body: this.#hasBody
          ? isJson
            ? JSON.stringify(payload)
            : (payload as BodyInit)
          : undefined,
        signal: this.#signal,
      });
      raw = await this.#target.fetch(req);
    } else {
      throw new TestingConfigurationError(
        "Invalid request target: expected a TestingApp, HttpApp, fetch function, or base URL string.",
      );
    }

    const res = await bufferResponse(raw);
    this.#onResponse?.(res);

    for (const assertion of this.#assertions) {
      await assertion(res);
    }
    return res;
  }
}

/** 面向单个目标的 HTTP 测试客户端。 */
export interface TestClient {
  get(path: string): TestRequest;
  post(path: string): TestRequest;
  put(path: string): TestRequest;
  patch(path: string): TestRequest;
  delete(path: string): TestRequest;
  head(path: string): TestRequest;
  options(path: string): TestRequest;
  request(method: string, path: string): TestRequest;
  graphql(
    query: string,
    variables?: Record<string, unknown>,
    operationName?: string,
    path?: string,
  ): TestRequest;
}

/** 带持久化 CookieJar 与默认请求头的会话型 HTTP 测试代理。 */
export interface TestAgent extends TestClient {
  bearer(token: string): this;
  clearBearer(): this;
  setHeader(name: string, value: string): this;
  removeHeader(name: string): this;
  getCookie(name: string): string | undefined;
  setCookie(name: string, value: string): this;
  clearCookies(): this;
}

function buildClientMethods(factory: (method: string, path: string) => TestRequest): TestClient {
  return {
    get: (path) => factory("GET", path),
    post: (path) => factory("POST", path),
    put: (path) => factory("PUT", path),
    patch: (path) => factory("PATCH", path),
    delete: (path) => factory("DELETE", path),
    head: (path) => factory("HEAD", path),
    options: (path) => factory("OPTIONS", path),
    request: (method, path) => factory(method, path),
    graphql: (query, variables, operationName, path = "/graphql") =>
      factory("POST", path).send({
        query,
        ...(variables !== undefined ? { variables } : {}),
        ...(operationName !== undefined ? { operationName } : {}),
      }),
  };
}

/** 创建带持久化 CookieJar 与默认请求头的会话型 `TestAgent`。 */
export function createTestAgent(target: RequestTarget): TestAgent {
  const defaultHeaders = new Headers();
  const cookieJar = new Map<string, string>();

  const updateCookiesFromResponse = (res: TestResponse): void => {
    const now = Date.now();
    for (const cookie of res.cookies) {
      const expiredByMaxAge = cookie.maxAge !== undefined && cookie.maxAge <= 0;
      const expiredByDate = cookie.expires !== undefined && cookie.expires.getTime() <= now;
      if (expiredByMaxAge || expiredByDate) {
        cookieJar.delete(cookie.name);
      } else {
        cookieJar.set(cookie.name, cookie.value);
      }
    }
  };

  const client = buildClientMethods(
    (method, path) =>
      new TestRequest(target, method, path, {
        defaultHeaders,
        defaultCookies: cookieJar,
        onResponse: updateCookiesFromResponse,
      }),
  );

  const agent: TestAgent = {
    ...client,
    bearer(token: string) {
      defaultHeaders.set("authorization", `Bearer ${token}`);
      return agent;
    },
    clearBearer() {
      defaultHeaders.delete("authorization");
      return agent;
    },
    setHeader(name: string, value: string) {
      defaultHeaders.set(name, value);
      return agent;
    },
    removeHeader(name: string) {
      defaultHeaders.delete(name);
      return agent;
    },
    getCookie(name: string) {
      return cookieJar.get(name);
    },
    setCookie(name: string, value: string) {
      cookieJar.set(name, value);
      return agent;
    },
    clearCookies() {
      cookieJar.clear();
      return agent;
    },
  };

  return agent;
}

/** 创建零端口（或针对真实 URL）的链式 HTTP 测试客户端；`request.agent(target)` 创建会话代理。 */
export const request = Object.assign(
  (target: RequestTarget): TestClient =>
    buildClientMethods((method, path) => new TestRequest(target, method, path)),
  { agent: createTestAgent },
);
