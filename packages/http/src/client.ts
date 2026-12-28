// @sunxjs/transform-ignore
import type { HttpMethod } from "./types.ts";
import type { InferSchemaOutput, RouteParams } from "./routing/types.ts";
import type { HttpSchema } from "./validation/types.ts";

/** Single endpoint contract entry used by `defineHttpContract()` and `createHttpClient()`. */
export interface HttpEndpointContract<
  Method extends HttpMethod = HttpMethod,
  Path extends string = string,
  Params extends HttpSchema | undefined = HttpSchema | undefined,
  Query extends HttpSchema | undefined = HttpSchema | undefined,
  HeadersSchema extends HttpSchema | undefined = HttpSchema | undefined,
  Body extends HttpSchema | undefined = HttpSchema | undefined,
  ResponseSchema extends HttpSchema | undefined = HttpSchema | undefined,
> {
  readonly method: Method;
  readonly path: Path;
  readonly params?: Params;
  readonly query?: Query;
  readonly headers?: HeadersSchema;
  readonly body?: Body;
  readonly response?: ResponseSchema;
}

/** Collection of named HTTP endpoint contracts. */
export type HttpContractMap = Readonly<Record<string, HttpEndpointContract>>;

type ExtractParamNames<Path extends string> = Path extends `${string}:${infer Param}/${infer Rest}`
  ? Param | ExtractParamNames<`/${Rest}`>
  : Path extends `${string}:${infer Param}`
    ? Param extends `${infer Name}*`
      ? Name
      : Param
    : Path extends `${string}*`
      ? "*"
      : never;

type ResolveParams<E extends HttpEndpointContract> = E["params"] extends HttpSchema
  ? InferSchemaOutput<E["params"]>
  : [ExtractParamNames<E["path"]>] extends [never]
    ? undefined
    : Record<ExtractParamNames<E["path"]>, string | number> & RouteParams<E["path"]>;

type ResolveQuery<E extends HttpEndpointContract> = E["query"] extends HttpSchema
  ? InferSchemaOutput<E["query"]>
  : undefined;

type ResolveHeaders<E extends HttpEndpointContract> = E["headers"] extends HttpSchema
  ? InferSchemaOutput<E["headers"]>
  : undefined;

type ResolveBody<E extends HttpEndpointContract> = E["body"] extends HttpSchema
  ? InferSchemaOutput<E["body"]>
  : undefined;

type ResolveResponse<E extends HttpEndpointContract> = E["response"] extends HttpSchema
  ? InferSchemaOutput<E["response"]>
  : unknown;

type RequestInputFields<E extends HttpEndpointContract> = (undefined extends ResolveParams<E>
  ? { readonly params?: Record<string, string | number> }
  : { readonly params: ResolveParams<E> }) &
  (undefined extends ResolveQuery<E>
    ? { readonly query?: Readonly<Record<string, unknown>> }
    : { readonly query: ResolveQuery<E> }) &
  (undefined extends ResolveHeaders<E>
    ? { readonly headers?: Readonly<Record<string, string>> }
    : { readonly headers: ResolveHeaders<E> }) &
  (undefined extends ResolveBody<E>
    ? { readonly body?: unknown }
    : { readonly body: ResolveBody<E> }) & {
    readonly signal?: AbortSignal;
    readonly headers?: Readonly<Record<string, string>>;
  };

type HasRequiredField<T> = {} extends T ? false : true;

type ClientMethod<E extends HttpEndpointContract> =
  HasRequiredField<RequestInputFields<E>> extends true
    ? (input: RequestInputFields<E>) => Promise<HttpClientResponse<ResolveResponse<E>>>
    : (input?: RequestInputFields<E>) => Promise<HttpClientResponse<ResolveResponse<E>>>;

/** Strongly typed HTTP client proxy generated from an `HttpContractMap`. */
export type TypedHttpClient<T extends HttpContractMap> = {
  readonly [K in keyof T]: ClientMethod<T[K]>;
};

/** Parsed response envelope returned by `createHttpClient()` methods. */
export interface HttpClientResponse<T = unknown> {
  readonly status: number;
  readonly ok: boolean;
  readonly headers: Headers;
  readonly data: T;
  readonly response: Response;
}

/** Error thrown when a client request responds with a non-2xx status and `throwOnError` is enabled. */
export class HttpClientError extends Error {
  readonly status: number;
  readonly data: unknown;
  readonly response: Response;
  readonly url: string;
  readonly method: string;

  constructor(status: number, data: unknown, response: Response, url: string, method: string) {
    super(`HTTP ${method} ${url} failed with status ${status}`);
    this.name = "HttpClientError";
    this.status = status;
    this.data = data;
    this.response = response;
    this.url = url;
    this.method = method;
  }
}

/** Configuration for `createHttpClient()`. */
export interface HttpClientOptions {
  readonly baseUrl: string;
  readonly fetch?: (request: Request) => Response | Promise<Response>;
  readonly headers?:
    | Readonly<Record<string, string>>
    | (() => Readonly<Record<string, string>> | Promise<Readonly<Record<string, string>>>);
  readonly throwOnError?: boolean;
  readonly onRequest?: (request: Request) => Request | void | Promise<Request | void>;
  readonly onResponse?: (response: Response) => Response | void | Promise<Response | void>;
}

/** Identity helper freezing an HTTP endpoint contract while preserving exact literal & schema types. */
export function defineHttpContract<const T extends HttpContractMap>(contract: T): T {
  const frozen: Record<string, HttpEndpointContract> = {};
  for (const [key, endpoint] of Object.entries(contract)) {
    frozen[key] = Object.freeze({ ...endpoint });
  }
  return Object.freeze(frozen) as T;
}

function interpolatePath(template: string, params: Record<string, unknown> | undefined): string {
  const normalized = template.startsWith("/") ? template : `/${template}`;
  return normalized
    .replaceAll(/:([A-Za-z0-9_]+)/g, (_match, name: string) => {
      const val = params?.[name];
      if (val === undefined || val === null) {
        throw new TypeError(`Missing required path parameter "${name}" for "${template}".`);
      }
      return encodeURIComponent(String(val));
    })
    .replace("*", () => {
      const wild = params?.["*"];
      return wild === undefined || wild === null ? "" : String(wild);
    });
}

function appendQuery(url: URL, query: Record<string, unknown> | undefined): void {
  if (!query) return;
  for (const [key, value] of Object.entries(query)) {
    if (value === undefined || value === null) continue;
    if (Array.isArray(value)) {
      for (const item of value) {
        if (item !== undefined && item !== null) url.searchParams.append(key, String(item));
      }
    } else {
      url.searchParams.set(key, String(value));
    }
  }
}

async function parseResponseBody(response: Response): Promise<unknown> {
  if (response.status === 204 || response.status === 205 || response.status === 304) {
    return undefined;
  }
  const ct = response.headers.get("content-type")?.toLowerCase() ?? "";
  if (ct.includes("application/json") || ct.includes("+json")) {
    const text = await response.text();
    if (!text) return undefined;
    try {
      return JSON.parse(text);
    } catch {
      return text;
    }
  }
  if (ct.startsWith("text/") || ct === "") {
    return await response.text();
  }
  return new Uint8Array(await response.arrayBuffer());
}

/**
 * Creates a zero-codegen, end-to-end type-safe HTTP client from a `defineHttpContract()` map.
 * Pass `fetch: (req) => app.inject(req)` for zero-port integration tests.
 */
export function createHttpClient<const T extends HttpContractMap>(
  contract: T,
  options: HttpClientOptions,
): TypedHttpClient<T> {
  const baseUrl = options.baseUrl.endsWith("/") ? options.baseUrl.slice(0, -1) : options.baseUrl;
  const doFetch = options.fetch ?? ((req: Request) => globalThis.fetch(req));
  const throwOnError = options.throwOnError ?? true;

  const client: Record<string, (input?: Record<string, unknown>) => Promise<HttpClientResponse>> =
    {};

  for (const [name, endpoint] of Object.entries(contract)) {
    client[name] = async (input = {}) => {
      const path = interpolatePath(
        endpoint.path,
        input.params as Record<string, unknown> | undefined,
      );
      const url = new URL(`${baseUrl}${path}`);
      appendQuery(url, input.query as Record<string, unknown> | undefined);

      const headers = new Headers();
      const baseHeaders =
        typeof options.headers === "function" ? await options.headers() : options.headers;
      if (baseHeaders) {
        for (const [k, v] of Object.entries(baseHeaders)) headers.set(k, v);
      }
      const reqHeaders = input.headers as Record<string, string> | undefined;
      if (reqHeaders) {
        for (const [k, v] of Object.entries(reqHeaders)) headers.set(k, v);
      }

      let bodyInit: Bun.BodyInit | undefined;
      const rawBody = input.body;
      if (rawBody !== undefined) {
        if (
          typeof rawBody === "string" ||
          rawBody instanceof Uint8Array ||
          rawBody instanceof ArrayBuffer ||
          rawBody instanceof FormData ||
          rawBody instanceof Blob ||
          rawBody instanceof URLSearchParams ||
          rawBody instanceof ReadableStream
        ) {
          bodyInit = rawBody as Bun.BodyInit;
        } else {
          if (!headers.has("content-type")) {
            headers.set("content-type", "application/json; charset=utf-8");
          }
          bodyInit = JSON.stringify(rawBody);
        }
      }

      let request = new Request(url.href, {
        method: endpoint.method,
        headers,
        ...(bodyInit === undefined || endpoint.method === "GET" || endpoint.method === "HEAD"
          ? {}
          : { body: bodyInit }),
        ...(input.signal ? { signal: input.signal as AbortSignal } : {}),
      });

      if (options.onRequest) {
        const replaced = await options.onRequest(request);
        if (replaced instanceof Request) request = replaced;
      }

      let response = await doFetch(request);
      if (options.onResponse) {
        const replaced = await options.onResponse(response);
        if (replaced instanceof Response) response = replaced;
      }

      const data = await parseResponseBody(response);
      if (!response.ok && throwOnError) {
        throw new HttpClientError(response.status, data, response, url.href, endpoint.method);
      }
      return {
        status: response.status,
        ok: response.ok,
        headers: response.headers,
        data,
        response,
      };
    };
  }

  return Object.freeze(client) as TypedHttpClient<T>;
}
