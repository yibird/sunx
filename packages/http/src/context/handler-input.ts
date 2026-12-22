// @sunxjs/transform-ignore
import type { BunRequest } from "bun";
import type { ModuleRef } from "@sunxjs/core";
import { HttpDefinitionError } from "../errors/index.ts";
import { html, json, noContent, redirect, text } from "../routing/response.ts";
import type { HttpSession } from "../session/index.ts";
import type { HttpContext, HttpMethod, RouteInfo, StateKey } from "../types.ts";
import type { RouteInput } from "../validation/index.ts";
import { HTTP_MODULE_REF, RequestContext } from "./request-context.ts";

const UNSET = Symbol("sunx.http.unset");
const registeredContextProps = new Map<string, StateKey<unknown>>();
const FORBIDDEN_CONTEXT_PROPS = new Set(["__proto__", "constructor", "prototype"]);

/**
 * 在 `RequestContext.prototype` 与 `HandlerInput.prototype` 上注册基于 `StateKey` 的零分配只读属性访问器（如 `ctx.webhook`）。
 * 对同一 `(name, key)` 幂等；若名称冲突或覆盖核心属性则抛出 `HttpDefinitionError`。
 */
export function defineContextProperty<T>(name: string, key: StateKey<T>): void {
  if (typeof name !== "string" || name.length === 0 || FORBIDDEN_CONTEXT_PROPS.has(name)) {
    throw new HttpDefinitionError(`Invalid context property name "${String(name)}".`);
  }
  if (typeof key !== "symbol") {
    throw new HttpDefinitionError(`Context property "${name}" key must be a StateKey symbol.`);
  }
  const existing = registeredContextProps.get(name);
  if (existing === key) return;
  if (
    existing !== undefined ||
    name in RequestContext.prototype ||
    name in HandlerInput.prototype
  ) {
    throw new HttpDefinitionError(`Context property "${name}" is already defined.`);
  }
  registeredContextProps.set(name, key);
  Object.defineProperty(RequestContext.prototype, name, {
    configurable: false,
    enumerable: false,
    get(this: RequestContext): T | undefined {
      return this.get(key);
    },
  });
  Object.defineProperty(HandlerInput.prototype, name, {
    configurable: false,
    enumerable: false,
    get(this: HandlerInput): T | undefined {
      return this.get(key);
    },
  });
}

export class HandlerInput implements HttpContext {
  readonly #ctx: RequestContext;
  readonly #params: unknown;
  readonly #query: unknown;
  readonly #headers: unknown;
  #valid: Readonly<RouteInput> | undefined;

  json(v: unknown, i?: ResponseInit): Response {
    return json(v, i);
  }
  text(v: string, i?: ResponseInit): Response {
    return text(v, i);
  }
  html(v: string, i?: ResponseInit): Response {
    return html(v, i);
  }
  redirect(u: string, s = 302): Response {
    return redirect(u, s);
  }
  noContent(i?: ResponseInit): Response {
    return noContent(i);
  }

  constructor(
    ctx: RequestContext,
    input: RouteInput | undefined,
    checkBody = true,
    precompiled = false,
    pRaw: unknown = UNSET,
    qRaw: unknown = UNSET,
    hRaw: unknown = UNSET,
  ) {
    this.#ctx = ctx;
    if (precompiled) {
      this.#params = pRaw;
      this.#query = qRaw;
      this.#headers = hRaw;
      this.#valid = input;
      return;
    }
    if (input === undefined) {
      this.#params = UNSET;
      this.#query = UNSET;
      this.#headers = UNSET;
      this.#valid = undefined;
      return;
    }
    const p = input.params;
    const q = input.query;
    const h = input.headers;
    this.#params = p !== undefined || "params" in input ? p : UNSET;
    this.#query = q !== undefined || "query" in input ? q : UNSET;
    this.#headers = h !== undefined || "headers" in input ? h : UNSET;
    this.#valid = input;
    if (checkBody && (input.body !== undefined || "body" in input)) {
      (this as { body?: unknown }).body = input.body;
    }
  }
  get valid(): Readonly<RouteInput> {
    if (this.#valid !== undefined) return this.#valid;
    const out: Record<string, unknown> = {};
    if (this.#params !== UNSET) out.params = this.#params;
    if (this.#query !== UNSET) out.query = this.#query;
    if (this.#headers !== UNSET) out.headers = this.#headers;
    if (this instanceof HandlerBodyInput) out.body = this.body;
    return (this.#valid = out as Readonly<RouteInput>);
  }
  get req(): BunRequest {
    return this.#ctx.request;
  }
  get request(): BunRequest {
    return this.#ctx.request;
  }
  get method(): HttpMethod {
    return this.#ctx.method;
  }
  get path(): string {
    return this.#ctx.path;
  }
  get route(): RouteInfo {
    return this.#ctx.route;
  }
  /** @internal */
  get [HTTP_MODULE_REF](): ModuleRef | undefined {
    return this.#ctx[HTTP_MODULE_REF];
  }
  get params() {
    return (this.#params === UNSET ? this.#ctx.params : this.#params) as Readonly<
      Record<string, string>
    >;
  }
  get rawParams(): Readonly<Record<string, string>> {
    return this.#ctx.rawParams;
  }
  get query() {
    return (this.#query === UNSET ? this.#ctx.query : this.#query) as URLSearchParams;
  }
  get searchParams(): URLSearchParams {
    return this.#ctx.query;
  }
  get headers() {
    return (this.#headers === UNSET ? this.#ctx.headers : this.#headers) as Headers;
  }
  get requestHeaders(): Headers {
    return this.#ctx.requestHeaders;
  }
  get transportBodyLength(): number | undefined {
    return this.#ctx.transportBodyLength;
  }
  get parsedBody(): unknown {
    return this.#ctx.parsedBody;
  }
  setParsedBody(value: unknown): void {
    this.#ctx.setParsedBody(value);
  }
  get rawBody(): Uint8Array | undefined {
    return this.#ctx.rawBody;
  }
  setRawBody(bytes: Uint8Array): void {
    this.#ctx.setRawBody(bytes);
  }
  get state() {
    return this.#ctx.state;
  }
  get cookies() {
    return this.#ctx.cookies;
  }
  get session(): HttpSession {
    return this.#ctx.session;
  }
  get ip() {
    return this.#ctx.ip;
  }
  get scope() {
    return this.#ctx.scope;
  }
  get signal() {
    return this.#ctx.signal;
  }
  get<T>(k: StateKey<T>) {
    return this.#ctx.get(k);
  }
  has(k: StateKey<unknown>) {
    return this.#ctx.has(k);
  }
  set<T>(k: StateKey<T>, v: T) {
    this.#ctx.set(k, v);
  }
  delete(k: StateKey<unknown>) {
    return this.#ctx.delete(k);
  }
  onAbort(l: (r?: unknown) => void) {
    return this.#ctx.onAbort(l);
  }
  abort(r?: unknown) {
    this.#ctx.abort(r);
  }
}

class HandlerBodyInput extends HandlerInput {
  readonly body: unknown;
  constructor(
    ctx: RequestContext,
    input: RouteInput | undefined,
    bodyVal: unknown,
    precompiled = false,
    pRaw: unknown = UNSET,
    qRaw: unknown = UNSET,
    hRaw: unknown = UNSET,
  ) {
    super(ctx, input, false, precompiled, pRaw, qRaw, hRaw);
    this.body = bodyVal;
  }
}

export const createBodyOnlyHandlerInput = (ctx: RequestContext, bodyVal: unknown): HttpContext =>
  new HandlerBodyInput(ctx, undefined, bodyVal, true, UNSET, UNSET, UNSET);

export const createParamsOnlyHandlerInput = (
  ctx: RequestContext,
  paramsVal: unknown,
): HttpContext => new HandlerInput(ctx, undefined, false, true, paramsVal, UNSET, UNSET);

export const createQueryOnlyHandlerInput = (ctx: RequestContext, queryVal: unknown): HttpContext =>
  new HandlerInput(ctx, undefined, false, true, UNSET, queryVal, UNSET);

export const createParamsQueryHandlerInput = (
  ctx: RequestContext,
  paramsVal: unknown,
  queryVal: unknown,
): HttpContext => new HandlerInput(ctx, undefined, false, true, paramsVal, queryVal, UNSET);

export function compileHandlerInputFactory(
  hasParams: boolean,
  hasQuery: boolean,
  hasHeaders: boolean,
  hasBody: boolean,
): (ctx: RequestContext, input: RouteInput) => HttpContext {
  if (hasBody) {
    if (!hasParams && !hasQuery && !hasHeaders) {
      return (ctx, input) =>
        new HandlerBodyInput(ctx, input, input.body, true, UNSET, UNSET, UNSET);
    }
    return (ctx, input) =>
      new HandlerBodyInput(
        ctx,
        input,
        input.body,
        true,
        hasParams ? input.params : UNSET,
        hasQuery ? input.query : UNSET,
        hasHeaders ? input.headers : UNSET,
      );
  }
  return (ctx, input) =>
    new HandlerInput(
      ctx,
      input,
      false,
      true,
      hasParams ? input.params : UNSET,
      hasQuery ? input.query : UNSET,
      hasHeaders ? input.headers : UNSET,
    );
}

export const createHandlerInput = (ctx: RequestContext, input: RouteInput): HttpContext =>
  input.body !== undefined || "body" in input
    ? new HandlerBodyInput(ctx, input, input.body)
    : new HandlerInput(ctx, input, false);
