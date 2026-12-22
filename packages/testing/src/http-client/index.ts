import type { TestResponse } from "./response.ts";
import { type RequestTarget, TestRequest } from "./request.ts";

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
