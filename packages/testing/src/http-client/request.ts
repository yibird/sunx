import { TestingAssertionError, TestingConfigurationError } from "../errors.ts";
import { type TestResponse, bufferResponse } from "./response.ts";
import { getSetCookieLines, mergeCookieHeader } from "./cookies.ts";
import { deepEqual, previewBody } from "./assertions.ts";

/** 支持传递给 `request(target)` 的应用或处理函数目标。 */
export type RequestTarget =
  | { inject(input: any): Promise<Response> }
  | { fetch(request: Request): Response | Promise<Response> }
  | ((request: Request) => Response | Promise<Response>)
  | string;

type AssertionFn = (res: TestResponse) => unknown | Promise<unknown>;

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
