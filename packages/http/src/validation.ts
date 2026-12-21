// @sunxjs/transform-ignore
import type { BunRequest } from "bun";
import { RequestContext } from "./context.ts";
import { HttpDefinitionError, HttpError, HttpStatus, HttpValidationError } from "./errors.ts";
import type { HttpStatusCode } from "./errors.ts";
import type { HttpContext, RouteInfo } from "./types.ts";

export type JsonSchema = Readonly<Record<string, unknown>>;
export type SchemaSource = "params" | "query" | "headers" | "body";
export type ResponseSchemaMode = "strip" | "validate" | "none";
export type SchemaPathSegment = PropertyKey | { readonly key: PropertyKey };
export interface SchemaIssue {
  readonly message: string;
  readonly path?: readonly SchemaPathSegment[] | undefined;
}
export interface SchemaSuccess<T> {
  readonly value: T;
  readonly issues?: undefined;
}
export interface SchemaFailure {
  readonly issues: readonly SchemaIssue[];
}
export type SchemaResult<T> = SchemaSuccess<T> | SchemaFailure;
export type StandardJsonSchemaTarget = "draft-2020-12" | "draft-07" | "openapi-3.0" | (string & {});
export interface StandardJsonSchemaConverter {
  readonly input: (options: {
    readonly target: StandardJsonSchemaTarget;
    readonly libraryOptions?: Readonly<Record<string, unknown>>;
  }) => JsonSchema;
  readonly output?: (options: {
    readonly target: StandardJsonSchemaTarget;
    readonly libraryOptions?: Readonly<Record<string, unknown>>;
  }) => JsonSchema;
}
export interface StandardSchemaV1<Input = unknown, Output = Input> {
  readonly "~standard": StandardSchemaV1Props<Input, Output>;
}
export interface StandardSchemaV1Props<Input = unknown, Output = Input> {
  readonly version: 1;
  readonly vendor: string;
  readonly validate: (value: unknown) => SchemaResult<Output> | Promise<SchemaResult<Output>>;
  readonly types?: { readonly input: Input; readonly output: Output };
  readonly jsonSchema?: StandardJsonSchemaConverter;
}
export interface SchemaContext {
  readonly source: SchemaSource | "response";
  readonly request: BunRequest;
  readonly route: RouteInfo;
}
export interface SchemaAdapter<T = unknown> {
  readonly "~sunx.schema": "adapter";
  readonly validate: (
    value: unknown,
    context: SchemaContext,
  ) => SchemaResult<T> | Promise<SchemaResult<T>>;
  readonly jsonSchema?: JsonSchema;
}
export type HttpSchema<T = unknown> = StandardSchemaV1<unknown, T> | SchemaAdapter<T>;
export interface MultipartLimits {
  readonly maxFileSize?: number;
  readonly maxFiles?: number;
  readonly allowedMimeTypes?: readonly string[];
}
export interface RouteSchemas<Path extends string = string> {
  /** 可选声明路由路径模板，供单参数 `@Get(schemaWithPath)` 复用，避免路径字符串重复。 */
  readonly path?: Path;
  readonly params?: HttpSchema;
  readonly query?: HttpSchema;
  readonly headers?: HttpSchema;
  readonly body?: HttpSchema;
  readonly response?: HttpSchema | Readonly<Record<number, HttpSchema>>;
  /**
   * 覆盖单路由响应 Schema 运行期策略（默认继承 `HttpModuleOptions.responseMode`，全局默认 `"strip"`）：
   * - `"strip"`：按响应 JSON Schema 预编译白名单序列化器，单趟剥离未声明字段并直出 JSON；
   * - `"validate"`：运行期执行完整响应 Schema 校验（不合法抛 `500` 且隐藏内部细节），再按白名单序列化；
   * - `"none"`：仅用于 OpenAPI 文档生成，运行期零介入。
   */
  readonly responseMode?: ResponseSchemaMode;
  readonly status?: HttpStatusCode | (number & {});
  readonly responseHeaders?: Bun.HeadersInit;
  readonly timeoutMs?: number;
  readonly preserveRawBody?: boolean;
  readonly limits?: MultipartLimits;
}
export type RouteInputSchemas = RouteSchemas;
export interface RouteInputJsonSchemas {
  readonly params?: JsonSchema;
  readonly query?: JsonSchema;
  readonly headers?: JsonSchema;
  readonly body?: JsonSchema;
}
export interface RouteInput {
  readonly params?: unknown;
  readonly query?: unknown;
  readonly headers?: unknown;
  readonly body?: unknown;
}
export interface HttpValidationIssue extends SchemaIssue {
  readonly source: SchemaSource;
}
export interface RouteInputJsonSchemaReport {
  readonly jsonSchemas?: RouteInputJsonSchemas;
  readonly missing: readonly SchemaSource[];
}

const SOURCES = ["params", "query", "headers", "body"] as const;
const EMPTY_MISSING: readonly SchemaSource[] = Object.freeze([]);
const isObjOrFn = (v: unknown) => v !== null && (typeof v === "object" || typeof v === "function");

export function isStandardSchema(value: unknown): value is StandardSchemaV1 {
  if (!isObjOrFn(value)) return false;
  const std = (value as { "~standard"?: unknown })["~standard"];
  return (
    !!std &&
    typeof std === "object" &&
    (std as { version?: unknown }).version === 1 &&
    typeof (std as { validate?: unknown }).validate === "function"
  );
}

export const isSchemaAdapter = (value: unknown): value is SchemaAdapter =>
  isObjOrFn(value) &&
  (value as { "~sunx.schema"?: unknown })["~sunx.schema"] === "adapter" &&
  typeof (value as { validate?: unknown }).validate === "function";

export const createSchemaAdapter = <T>(
  validate: SchemaAdapter<T>["validate"],
  options: { readonly jsonSchema?: JsonSchema } = {},
): SchemaAdapter<T> =>
  Object.freeze({
    "~sunx.schema": "adapter" as const,
    validate,
    ...(options.jsonSchema === undefined ? {} : { jsonSchema: options.jsonSchema }),
  });

export function assertRouteSchemas(schemas: RouteSchemas | undefined): void {
  if (schemas === undefined) return;
  if (!schemas || typeof schemas !== "object" || Array.isArray(schemas)) {
    throw new HttpDefinitionError("Route schemas must be an object.");
  }
  if ("schema" in schemas) {
    throw new HttpDefinitionError(
      'Pass route schemas directly as the second decorator argument, e.g. @Get("/:id", { params: UserId }), not { schema: { ... } }.',
    );
  }
  if (schemas.path !== undefined && typeof schemas.path !== "string") {
    throw new HttpDefinitionError("Route schemas.path must be a string.");
  }
  for (const s of SOURCES) {
    if (schemas[s] !== undefined && !isStandardSchema(schemas[s]) && !isSchemaAdapter(schemas[s])) {
      throw new HttpDefinitionError(
        `Route input "${s}" must be a Standard Schema v1 compatible schema or a @sunxjs/http SchemaAdapter.`,
      );
    }
  }
  if (schemas.response !== undefined) {
    if (isStandardSchema(schemas.response) || isSchemaAdapter(schemas.response)) {
      // valid single response schema
    } else if (
      schemas.response &&
      typeof schemas.response === "object" &&
      !Array.isArray(schemas.response)
    ) {
      for (const [k, v] of Object.entries(schemas.response)) {
        if (!/^[1-5]\d\d$/.test(k) || (!isStandardSchema(v) && !isSchemaAdapter(v))) {
          throw new HttpDefinitionError(
            `Route response schema entry "${k}" must map an HTTP status code (100-599) to a Standard Schema v1 or SchemaAdapter.`,
          );
        }
      }
    } else {
      throw new HttpDefinitionError(
        "Route response schema must be a Standard Schema v1, SchemaAdapter, or status-code map.",
      );
    }
  }
  if (
    schemas.responseMode !== undefined &&
    schemas.responseMode !== "strip" &&
    schemas.responseMode !== "validate" &&
    schemas.responseMode !== "none"
  ) {
    throw new HttpDefinitionError('Route responseMode must be "strip", "validate", or "none".');
  }
  if (
    schemas.status !== undefined &&
    (!Number.isInteger(schemas.status) || schemas.status < 200 || schemas.status > 599)
  ) {
    throw new HttpDefinitionError("Route status must be an integer between 200 and 599.");
  }
  if (
    schemas.timeoutMs !== undefined &&
    (!Number.isFinite(schemas.timeoutMs) || schemas.timeoutMs < 0)
  ) {
    throw new HttpDefinitionError("Route timeoutMs must be a non-negative finite number.");
  }
  if (schemas.preserveRawBody !== undefined && typeof schemas.preserveRawBody !== "boolean") {
    throw new HttpDefinitionError("Route preserveRawBody must be a boolean.");
  }
  const lim = schemas.limits;
  if (lim !== undefined) {
    if (!lim || typeof lim !== "object" || Array.isArray(lim))
      throw new HttpDefinitionError("Route limits must be an object.");
    if (
      lim.maxFileSize !== undefined &&
      (!Number.isInteger(lim.maxFileSize) || lim.maxFileSize <= 0)
    ) {
      throw new HttpDefinitionError("Route limits.maxFileSize must be a positive integer.");
    }
    if (lim.maxFiles !== undefined && (!Number.isInteger(lim.maxFiles) || lim.maxFiles < 0)) {
      throw new HttpDefinitionError("Route limits.maxFiles must be a non-negative integer.");
    }
    if (
      lim.allowedMimeTypes !== undefined &&
      (!Array.isArray(lim.allowedMimeTypes) ||
        lim.allowedMimeTypes.some((x) => typeof x !== "string" || !x.trim()))
    ) {
      throw new HttpDefinitionError(
        "Route limits.allowedMimeTypes must be an array of non-empty MIME type strings.",
      );
    }
  }
}

export type JsonSchemaConverterFn = (
  schema: StandardSchemaV1,
  target: "input" | "output",
) => JsonSchema | undefined;

const vendorJsonSchemaConverters = new Map<string, JsonSchemaConverterFn>();

const isJsonSchemaObject = (val: unknown): val is JsonSchema =>
  val !== null && typeof val === "object" && !Array.isArray(val);

/**
 * 按 `~standard.vendor` 注册外部 Schema 库的 JSON Schema 转换器（如 Valibot / ArkType / 自定义库）。
 * 返回取消注册函数（仅当注册表仍指向该转换器时移除）。
 */
export function registerJsonSchemaConverter(
  vendor: string,
  converter: JsonSchemaConverterFn,
): () => void {
  if (typeof vendor !== "string" || !vendor.trim()) {
    throw new HttpDefinitionError("JSON Schema converter vendor must be a non-empty string.");
  }
  if (typeof converter !== "function") {
    throw new HttpDefinitionError("JSON Schema converter must be a function.");
  }
  const key = vendor.trim();
  vendorJsonSchemaConverters.set(key, converter);
  return () => {
    if (vendorJsonSchemaConverters.get(key) === converter) {
      vendorJsonSchemaConverters.delete(key);
    }
  };
}

/**
 * 从 `HttpSchema` 提取 JSON Schema。
 * 优先级：`SchemaAdapter.jsonSchema` -> `~standard.jsonSchema` (`output` 优先 `conv.output`) ->
 * 已注册 vendor 转换器 -> 原生 `.toJSONSchema()`。
 */
export function extractJsonSchema(
  schema: HttpSchema | undefined,
  target: "input" | "output" = "input",
): JsonSchema | undefined {
  if (schema === undefined) return undefined;
  if (isSchemaAdapter(schema)) return schema.jsonSchema;
  if (!isStandardSchema(schema)) return undefined;
  const std = schema["~standard"];
  const conv = (std as { jsonSchema?: unknown }).jsonSchema;
  if (conv && typeof conv === "object") {
    const typed = conv as StandardJsonSchemaConverter;
    const fn =
      target === "output"
        ? typeof typed.output === "function"
          ? typed.output
          : typeof typed.input === "function"
            ? typed.input
            : undefined
        : typeof typed.input === "function"
          ? typed.input
          : undefined;
    if (fn !== undefined) {
      try {
        const val = fn({ target: "draft-2020-12" });
        if (isJsonSchemaObject(val)) return val;
      } catch {
        // 回退至 vendor 转换器或原生 .toJSONSchema()
      }
    }
  }
  const registered = vendorJsonSchemaConverters.get(std.vendor);
  if (registered !== undefined) {
    try {
      const val = registered(schema, target);
      if (isJsonSchemaObject(val)) return val;
    } catch {
      // 回退至原生 .toJSONSchema()
    }
  }
  const toJson = (schema as { toJSONSchema?: unknown }).toJSONSchema;
  if (typeof toJson === "function") {
    try {
      const val = (toJson as () => unknown).call(schema);
      if (isJsonSchemaObject(val)) return val;
    } catch {
      // 忽略转换失败
    }
  }
  return undefined;
}

export function inputJsonSchemaReport(
  schemas: RouteInputSchemas | undefined,
): RouteInputJsonSchemaReport {
  if (!schemas) return { missing: EMPTY_MISSING };
  const out: { params?: JsonSchema; query?: JsonSchema; headers?: JsonSchema; body?: JsonSchema } =
    {};
  const missing: SchemaSource[] = [];
  for (const s of SOURCES) {
    if (schemas[s] === undefined) continue;
    const val = extractJsonSchema(schemas[s], "input");
    if (val === undefined) missing.push(s);
    else out[s] = val;
  }
  return {
    ...(Object.keys(out).length ? { jsonSchemas: Object.freeze(out) } : {}),
    missing: missing.length ? Object.freeze(missing) : EMPTY_MISSING,
  };
}

class BodyDecodeError extends Error {}

function entriesToObj(entries: Iterable<readonly [string, unknown]>): Record<string, unknown> {
  const out = Object.create(null) as Record<string, unknown>;
  for (const [k, v] of entries) {
    const cur = out[k];
    if (cur === undefined) out[k] = v;
    else if (Array.isArray(cur)) cur.push(v);
    else out[k] = [cur, v];
  }
  return out;
}

/**
 * 单趟解析 URL 查询串为键值字典：无 `%` 时直接切片解码（跳过 `new URLSearchParams()` 与 `ContextBag` 分配）；
 * 含 `%` 编码时回退 WHATWG `URLSearchParams` 保证百分号解码语义 100% 一致。
 */
export function parseQueryRecord(url: string): Record<string, unknown> {
  const out = Object.create(null) as Record<string, unknown>;
  const q = url.indexOf("?");
  if (q === -1) return out;
  const h = url.indexOf("#");
  if (h !== -1 && h < q) return out;
  const end = h === -1 ? url.length : h;
  if (q + 1 >= end) return out;
  const pct = url.indexOf("%", q + 1);
  if (pct !== -1 && pct < end) {
    return entriesToObj(new URLSearchParams(url.slice(q + 1, end)));
  }
  let pos = q + 1;
  while (pos <= end) {
    let amp = url.indexOf("&", pos);
    if (amp === -1 || amp > end) amp = end;
    if (amp > pos) {
      const eq = url.indexOf("=", pos);
      let rawK: string;
      let rawV: string;
      if (eq === -1 || eq >= amp) {
        rawK = url.slice(pos, amp);
        rawV = "";
      } else {
        rawK = url.slice(pos, eq);
        rawV = url.slice(eq + 1, amp);
      }
      const k = rawK.indexOf("+") === -1 ? rawK : rawK.replaceAll("+", " ");
      const v = rawV.indexOf("+") === -1 ? rawV : rawV.replaceAll("+", " ");
      const cur = out[k];
      if (cur === undefined) out[k] = v;
      else if (Array.isArray(cur)) cur.push(v);
      else out[k] = [cur, v];
    }
    if (amp === end) break;
    pos = amp + 1;
  }
  return out;
}

function readQueryObj(ctx: HttpContext): Record<string, unknown> {
  return ctx instanceof RequestContext
    ? parseQueryRecord(ctx.request.url)
    : entriesToObj(ctx.query);
}

function headersToObj(headers: Headers): Record<string, string> {
  const out = Object.create(null) as Record<string, string>;
  headers.forEach((v, k) => {
    out[k] = v;
  });
  return out;
}

function normalizeIssue(issue: SchemaIssue | undefined, source: SchemaSource): HttpValidationIssue {
  const message =
    typeof issue?.message === "string" && issue.message ? issue.message : "Validation failed";
  if (!Array.isArray(issue?.path) || issue.path.length === 0) return { source, message };
  const path = issue.path.map((seg) => {
    const raw = typeof seg === "object" && seg !== null && "key" in seg ? seg.key : seg;
    if (typeof raw === "string" || typeof raw === "number") return raw;
    return typeof raw === "symbol" ? (raw.description ?? raw.toString()) : String(raw);
  });
  return { source, path, message };
}

function enforceMultipartLimits(
  entries: Iterable<readonly [string, unknown]>,
  lim: MultipartLimits,
): void {
  let files = 0;
  for (const [, val] of entries) {
    if (!(val instanceof Blob)) continue;
    if (lim.maxFiles !== undefined && ++files > lim.maxFiles) {
      throw new HttpError(
        HttpStatus.CONTENT_TOO_LARGE,
        `Too many uploaded files (max ${lim.maxFiles}).`,
      );
    }
    if (lim.maxFileSize !== undefined && val.size > lim.maxFileSize) {
      throw new HttpError(
        HttpStatus.CONTENT_TOO_LARGE,
        `Uploaded file exceeds maximum size of ${lim.maxFileSize} bytes.`,
      );
    }
    if (lim.allowedMimeTypes !== undefined) {
      const mime = (val.type || "").split(";", 1)[0]!.trim().toLowerCase();
      const ok =
        !!mime &&
        lim.allowedMimeTypes.some((raw) => {
          const p = raw.trim().toLowerCase();
          return p === "*/*" || p === mime || (p.endsWith("/*") && mime.startsWith(p.slice(0, -1)));
        });
      if (!ok)
        throw new HttpError(
          HttpStatus.UNSUPPORTED_MEDIA_TYPE,
          `Unsupported file MIME type "${mime || "unknown"}".`,
        );
    }
  }
}

function normalizeContentType(raw: string | null): string {
  if (raw === null || raw.length === 0) return "";
  if (
    raw === "application/json" ||
    raw === "application/json; charset=utf-8" ||
    raw === "application/json;charset=utf-8" ||
    raw === "application/json; charset=UTF-8"
  ) {
    return "application/json";
  }
  const semi = raw.indexOf(";");
  const head = semi === -1 ? raw : raw.slice(0, semi);
  return head.trim().toLowerCase();
}

function isBlankText(raw: string): boolean {
  const len = raw.length;
  for (let i = 0; i < len; i++) {
    const c = raw.charCodeAt(i);
    if (c > 32) {
      return c > 127 ? raw.trim().length === 0 : false;
    }
    if (c !== 32 && c !== 9 && c !== 10 && c !== 13 && c !== 12 && c !== 11) {
      return false;
    }
  }
  return true;
}

async function decodeBody(
  req: BunRequest,
  preserveRaw?: boolean,
  limits?: MultipartLimits,
): Promise<unknown> {
  if (req.bodyUsed)
    throw new HttpError(500, "Request body was already consumed before input validation.", {
      expose: false,
    });
  if (req.body === null) return undefined;
  const cl = req.headers.get("content-length");
  if (cl !== null && (cl === "0" || cl.trim() === "0") && !req.headers.has("transfer-encoding"))
    return undefined;
  const src = preserveRaw === true ? req.clone() : req;
  const ct = normalizeContentType(req.headers.get("content-type"));
  if (ct === "application/json" || ct.endsWith("+json")) {
    let raw: string;
    try {
      raw = await src.text();
    } catch {
      throw new BodyDecodeError("Invalid request body: unable to read JSON payload.");
    }
    if (isBlankText(raw)) return undefined;
    try {
      return JSON.parse(raw);
    } catch {
      throw new BodyDecodeError("Invalid request body: malformed JSON.");
    }
  }
  if (ct === "application/x-www-form-urlencoded" || ct === "multipart/form-data") {
    let fd: unknown;
    try {
      fd = await src.formData();
    } catch {
      throw new BodyDecodeError("Invalid request body: malformed form data.");
    }
    const entries = fd as Iterable<readonly [string, unknown]>;
    if (ct === "multipart/form-data" && limits !== undefined)
      enforceMultipartLimits(entries, limits);
    return entriesToObj(entries);
  }
  if (ct === "application/octet-stream") {
    let ab: ArrayBuffer;
    try {
      ab = await src.arrayBuffer();
    } catch {
      throw new BodyDecodeError("Invalid request body: unable to read binary payload.");
    }
    return new Uint8Array(ab);
  }
  try {
    return await src.text();
  } catch {
    throw new BodyDecodeError("Invalid request body: unable to read text payload.");
  }
}

const isThenable = (v: unknown): v is PromiseLike<unknown> =>
  typeof v === "object" && v !== null && typeof (v as { then?: unknown }).then === "function";

type CompiledSourceFn = (value: unknown, ctx: HttpContext) => unknown;

function compileSourceValidator(schema: HttpSchema, source: SchemaSource): CompiledSourceFn {
  if (isStandardSchema(schema)) {
    const props = schema["~standard"];
    const fn = props.validate;
    return (value) => fn.call(props, value);
  }
  const adapter = schema as SchemaAdapter;
  const fn = adapter.validate;
  return (value, ctx) =>
    fn.call(adapter, value, { source, request: ctx.request, route: ctx.route });
}

const VALIDATION_FAILED = Symbol("sunx.http.validationFailed");

function invalidAdapterError(source: SchemaSource): HttpError {
  return new HttpError(500, `Schema adapter for "${source}" returned an invalid result.`, {
    expose: false,
  });
}

function collectIssues(
  rawIssues: unknown,
  source: SchemaSource,
  existing: HttpValidationIssue[] | undefined,
): HttpValidationIssue[] {
  const target = existing ?? [];
  if (!Array.isArray(rawIssues) || rawIssues.length === 0) {
    target.push({ source, message: "Validation failed" });
  } else {
    for (let i = 0; i < rawIssues.length; i++) {
      target.push(normalizeIssue(rawIssues[i] as SchemaIssue | undefined, source));
    }
  }
  return target;
}

function unwrapSyncStep(
  res: unknown,
  source: SchemaSource,
  issuesRef: { list: HttpValidationIssue[] | undefined },
): unknown {
  if (!res || typeof res !== "object") throw invalidAdapterError(source);
  const rawIssues = (res as { issues?: unknown }).issues;
  if (rawIssues !== undefined) {
    issuesRef.list = collectIssues(rawIssues, source, issuesRef.list);
    return VALIDATION_FAILED;
  }
  const val = (res as { value?: unknown }).value;
  if (val === undefined && !("value" in res)) throw invalidAdapterError(source);
  return val;
}

function applyValidationResult(
  res: unknown,
  source: SchemaSource,
  input: Record<string, unknown>,
  issues: HttpValidationIssue[],
): void {
  if (!res || typeof res !== "object") throw invalidAdapterError(source);
  const rawIssues = (res as { issues?: unknown }).issues;
  if (rawIssues !== undefined) {
    collectIssues(rawIssues, source, issues);
    return;
  }
  const val = (res as { value?: unknown }).value;
  if (val === undefined && !("value" in res)) throw invalidAdapterError(source);
  input[source] = val;
}

function runCompiledStep(
  fn: CompiledSourceFn,
  value: unknown,
  ctx: HttpContext,
  source: SchemaSource,
  input: Record<string, unknown>,
  issues: HttpValidationIssue[],
): Promise<void> | undefined {
  const res = fn(value, ctx);
  if (isThenable(res)) {
    return Promise.resolve(res).then((resolved) =>
      applyValidationResult(resolved, source, input, issues),
    );
  }
  applyValidationResult(res, source, input, issues);
  return undefined;
}

async function finishCompiledValidationAsync(
  pending: PromiseLike<unknown> | undefined,
  pendingSource: SchemaSource | undefined,
  qFn: CompiledSourceFn | undefined,
  hFn: CompiledSourceFn | undefined,
  bFn: CompiledSourceFn | undefined,
  preserveRawBody: boolean | undefined,
  limits: MultipartLimits | undefined,
  ctx: HttpContext,
  startIdx: number,
  input: Record<string, unknown>,
  initialIssues: HttpValidationIssue[] | undefined,
): Promise<RouteInput> {
  const issues = initialIssues ?? [];
  if (pending !== undefined && pendingSource !== undefined) {
    applyValidationResult(await pending, pendingSource, input, issues);
  }
  if (startIdx <= 1 && qFn !== undefined) {
    const p = runCompiledStep(qFn, readQueryObj(ctx), ctx, "query", input, issues);
    if (p !== undefined) await p;
  }
  if (startIdx <= 2 && hFn !== undefined) {
    const p = runCompiledStep(hFn, headersToObj(ctx.headers), ctx, "headers", input, issues);
    if (p !== undefined) await p;
  }
  if (bFn !== undefined) {
    let body: unknown;
    let ok = true;
    try {
      body = await decodeBody(ctx.request, preserveRawBody, limits);
    } catch (cause) {
      if (cause instanceof HttpError) throw cause;
      ok = false;
      issues.push({
        source: "body",
        message: cause instanceof BodyDecodeError ? cause.message : "Invalid request body",
      });
    }
    if (ok) {
      const p = runCompiledStep(bFn, body, ctx, "body", input, issues);
      if (p !== undefined) await p;
    }
  }
  if (issues.length) throw new HttpValidationError(issues);
  return input as RouteInput;
}

async function validateBodyOnlyAsync(
  bFn: CompiledSourceFn,
  preserveRawBody: boolean | undefined,
  limits: MultipartLimits | undefined,
  ctx: HttpContext,
): Promise<RouteInput> {
  let body: unknown;
  try {
    body = await decodeBody(ctx.request, preserveRawBody, limits);
  } catch (cause) {
    if (cause instanceof HttpError) throw cause;
    throw new HttpValidationError([
      {
        source: "body",
        message: cause instanceof BodyDecodeError ? cause.message : "Invalid request body",
      },
    ]);
  }
  let res = bFn(body, ctx);
  if (isThenable(res)) res = await res;
  if (!res || typeof res !== "object") throw invalidAdapterError("body");
  const rawIssues = (res as { issues?: unknown }).issues;
  if (rawIssues !== undefined) {
    throw new HttpValidationError(collectIssues(rawIssues, "body", undefined));
  }
  const val = (res as { value?: unknown }).value;
  if (val === undefined && !("value" in res)) throw invalidAdapterError("body");
  return { body: val };
}

export function compileRouteValidator(
  schemas: RouteInputSchemas,
): (ctx: HttpContext) => RouteInput | Promise<RouteInput> {
  const pFn = schemas.params ? compileSourceValidator(schemas.params, "params") : undefined;
  const qFn = schemas.query ? compileSourceValidator(schemas.query, "query") : undefined;
  const hFn = schemas.headers ? compileSourceValidator(schemas.headers, "headers") : undefined;
  const bFn = schemas.body ? compileSourceValidator(schemas.body, "body") : undefined;
  const preserveRaw = schemas.preserveRawBody;
  const limits = schemas.limits;

  // Fast specialized monomorphic validators for the most common REST schema combinations.
  if (bFn === undefined && hFn === undefined) {
    if (pFn !== undefined && qFn === undefined) {
      return (ctx: HttpContext): RouteInput | Promise<RouteInput> => {
        const r0 = pFn(ctx.params, ctx);
        if (isThenable(r0)) {
          return finishCompiledValidationAsync(
            r0,
            "params",
            undefined,
            undefined,
            undefined,
            undefined,
            undefined,
            ctx,
            1,
            {},
            undefined,
          );
        }
        if (!r0 || typeof r0 !== "object") throw invalidAdapterError("params");
        const rawIssues = (r0 as { issues?: unknown }).issues;
        if (rawIssues !== undefined) {
          throw new HttpValidationError(collectIssues(rawIssues, "params", undefined));
        }
        const v0 = (r0 as { value?: unknown }).value;
        if (v0 === undefined && !("value" in r0)) throw invalidAdapterError("params");
        return { params: v0 };
      };
    }

    if (pFn === undefined && qFn !== undefined) {
      return (ctx: HttpContext): RouteInput | Promise<RouteInput> => {
        const r1 = qFn(readQueryObj(ctx), ctx);
        if (isThenable(r1)) {
          return finishCompiledValidationAsync(
            r1,
            "query",
            undefined,
            undefined,
            undefined,
            undefined,
            undefined,
            ctx,
            2,
            {},
            undefined,
          );
        }
        if (!r1 || typeof r1 !== "object") throw invalidAdapterError("query");
        const rawIssues = (r1 as { issues?: unknown }).issues;
        if (rawIssues !== undefined) {
          throw new HttpValidationError(collectIssues(rawIssues, "query", undefined));
        }
        const v1 = (r1 as { value?: unknown }).value;
        if (v1 === undefined && !("value" in r1)) throw invalidAdapterError("query");
        return { query: v1 };
      };
    }

    if (pFn !== undefined && qFn !== undefined) {
      return (ctx: HttpContext): RouteInput | Promise<RouteInput> => {
        const r0 = pFn(ctx.params, ctx);
        if (isThenable(r0)) {
          return finishCompiledValidationAsync(
            r0,
            "params",
            qFn,
            undefined,
            undefined,
            undefined,
            undefined,
            ctx,
            1,
            {},
            undefined,
          );
        }
        if (!r0 || typeof r0 !== "object") throw invalidAdapterError("params");
        let issues: HttpValidationIssue[] | undefined;
        let v0: unknown;
        const iss0 = (r0 as { issues?: unknown }).issues;
        if (iss0 !== undefined) {
          issues = collectIssues(iss0, "params", undefined);
        } else {
          v0 = (r0 as { value?: unknown }).value;
          if (v0 === undefined && !("value" in r0)) throw invalidAdapterError("params");
        }

        const r1 = qFn(readQueryObj(ctx), ctx);
        if (isThenable(r1)) {
          const partial: Record<string, unknown> = issues === undefined ? { params: v0 } : {};
          return finishCompiledValidationAsync(
            r1,
            "query",
            undefined,
            undefined,
            undefined,
            undefined,
            undefined,
            ctx,
            2,
            partial,
            issues,
          );
        }
        if (!r1 || typeof r1 !== "object") throw invalidAdapterError("query");
        const iss1 = (r1 as { issues?: unknown }).issues;
        if (iss1 !== undefined) {
          issues = collectIssues(iss1, "query", issues);
        }
        if (issues !== undefined) throw new HttpValidationError(issues);
        const v1 = (r1 as { value?: unknown }).value;
        if (v1 === undefined && !("value" in r1)) throw invalidAdapterError("query");
        return { params: v0, query: v1 };
      };
    }
  }

  if (bFn !== undefined && pFn === undefined && qFn === undefined && hFn === undefined) {
    return (ctx: HttpContext): Promise<RouteInput> =>
      validateBodyOnlyAsync(bFn, preserveRaw, limits, ctx);
  }

  return (ctx: HttpContext): RouteInput | Promise<RouteInput> => {
    const input: Record<string, unknown> = {};
    const issuesRef: { list: HttpValidationIssue[] | undefined } = { list: undefined };
    if (pFn !== undefined) {
      const r0 = pFn(ctx.params, ctx);
      if (isThenable(r0)) {
        return finishCompiledValidationAsync(
          r0,
          "params",
          qFn,
          hFn,
          bFn,
          preserveRaw,
          limits,
          ctx,
          1,
          input,
          issuesRef.list,
        );
      }
      const v0 = unwrapSyncStep(r0, "params", issuesRef);
      if (v0 !== VALIDATION_FAILED) input.params = v0;
    }
    if (qFn !== undefined) {
      const r1 = qFn(readQueryObj(ctx), ctx);
      if (isThenable(r1)) {
        return finishCompiledValidationAsync(
          r1,
          "query",
          qFn,
          hFn,
          bFn,
          preserveRaw,
          limits,
          ctx,
          2,
          input,
          issuesRef.list,
        );
      }
      const v1 = unwrapSyncStep(r1, "query", issuesRef);
      if (v1 !== VALIDATION_FAILED) input.query = v1;
    }
    if (hFn !== undefined) {
      const r2 = hFn(headersToObj(ctx.headers), ctx);
      if (isThenable(r2)) {
        return finishCompiledValidationAsync(
          r2,
          "headers",
          qFn,
          hFn,
          bFn,
          preserveRaw,
          limits,
          ctx,
          3,
          input,
          issuesRef.list,
        );
      }
      const v2 = unwrapSyncStep(r2, "headers", issuesRef);
      if (v2 !== VALIDATION_FAILED) input.headers = v2;
    }
    if (bFn !== undefined) {
      return finishCompiledValidationAsync(
        undefined,
        undefined,
        qFn,
        hFn,
        bFn,
        preserveRaw,
        limits,
        ctx,
        3,
        input,
        issuesRef.list,
      );
    }
    if (issuesRef.list !== undefined) throw new HttpValidationError(issuesRef.list);
    return input as RouteInput;
  };
}

export function validateRouteInput(
  schemas: RouteInputSchemas,
  ctx: HttpContext,
): RouteInput | Promise<RouteInput> {
  return compileRouteValidator(schemas)(ctx);
}

// ---------------------------------------------------------------------------
// Compiled Response Schema Projection, Validation & Fast JSON Serialization
// ---------------------------------------------------------------------------

export type SyncResponseSerializer = (value: unknown, status: number) => string | undefined | null;

export interface CompiledResponseProcessor {
  readonly syncSerializer: SyncResponseSerializer | undefined;
  readonly processAndSerialize:
    | ((
        value: unknown,
        status: number,
        ctx: HttpContext,
      ) => string | undefined | null | Promise<string | undefined | null>)
    | undefined;
}

type JsonValueEncoder = (value: unknown) => string | undefined;

interface CompiledObjectProp {
  readonly key: string;
  readonly prefixFirst: string;
  readonly prefixNext: string;
  readonly encode: JsonValueEncoder;
}

function unwrapToJson(raw: unknown): unknown {
  if (typeof raw === "object" && raw !== null) {
    const toJson = (raw as { toJSON?: unknown }).toJSON;
    if (typeof toJson === "function") return (toJson as () => unknown).call(raw);
  }
  return raw;
}

function encodeJsonString(val: unknown): string | undefined {
  if (typeof val !== "string") return JSON.stringify(val);
  const len = val.length;
  for (let i = 0; i < len; i++) {
    const c = val.charCodeAt(i);
    if (c < 32 || c === 34 || c === 92 || (c >= 0xd800 && c <= 0xdfff)) {
      return JSON.stringify(val);
    }
  }
  return `"${val}"`;
}

function encodeJsonNumber(val: unknown): string | undefined {
  if (typeof val === "number") return Number.isFinite(val) ? String(val) : "null";
  return JSON.stringify(val);
}

function encodeJsonBoolean(val: unknown): string | undefined {
  if (typeof val === "boolean") return val ? "true" : "false";
  return JSON.stringify(val);
}

function encodeJsonNull(val: unknown): string | undefined {
  return val === null ? "null" : JSON.stringify(val);
}

const encodeFallback: JsonValueEncoder = (val) => JSON.stringify(val);

function resolveLocalRef(ref: string, root: JsonSchema): JsonSchema | undefined {
  let prefix: string;
  if (ref.startsWith("#/$defs/")) prefix = "#/$defs/";
  else if (ref.startsWith("#/definitions/")) prefix = "#/definitions/";
  else return undefined;
  const containerKey = prefix === "#/$defs/" ? "$defs" : "definitions";
  const defs = root[containerKey];
  if (!isJsonSchemaObject(defs)) return undefined;
  const key = decodeURIComponent(ref.slice(prefix.length));
  if (key.includes("/")) return undefined;
  const target = defs[key];
  return isJsonSchemaObject(target) ? target : undefined;
}

function isNullBranch(branch: JsonSchema): boolean {
  return branch.type === "null" || ("const" in branch && branch.const === null);
}

function isObjectBranch(branch: JsonSchema): boolean {
  return (
    branch.type === "object" || (branch.type === undefined && isJsonSchemaObject(branch.properties))
  );
}

function compileObjectProperties(
  propsObj: JsonSchema,
  root: JsonSchema,
  depth: number,
  seenRefs: ReadonlySet<string>,
): readonly CompiledObjectProp[] {
  const keys = Object.keys(propsObj);
  const compiled: CompiledObjectProp[] = [];
  for (let i = 0; i < keys.length; i++) {
    const key = keys[i]!;
    const sub = propsObj[key];
    const prefixFirst = `${JSON.stringify(key)}:`;
    compiled.push({
      key,
      prefixFirst,
      prefixNext: `,${prefixFirst}`,
      encode: isJsonSchemaObject(sub)
        ? compileValueEncoder(sub, root, depth + 1, seenRefs)
        : encodeFallback,
    });
  }
  return compiled;
}

function compileUnionEncoder(
  rawBranches: readonly unknown[],
  root: JsonSchema,
  depth: number,
  seenRefs: ReadonlySet<string>,
): JsonValueEncoder {
  let allowsNull = false;
  const nonNull: JsonSchema[] = [];
  for (let i = 0; i < rawBranches.length; i++) {
    const rawBranch = rawBranches[i];
    if (!isJsonSchemaObject(rawBranch)) return encodeFallback;
    let b: JsonSchema = rawBranch;
    if (typeof b.$ref === "string") {
      if (seenRefs.has(b.$ref)) return encodeFallback;
      const resolved = resolveLocalRef(b.$ref, root);
      if (!resolved) return encodeFallback;
      b = resolved;
    }
    if (isNullBranch(b)) allowsNull = true;
    else nonNull.push(b);
  }
  if (nonNull.length === 0) return allowsNull ? encodeJsonNull : encodeFallback;
  if (nonNull.length === 1) {
    const inner = compileValueEncoder(nonNull[0]!, root, depth + 1, seenRefs);
    return allowsNull ? (val) => (val === null ? "null" : inner(val)) : inner;
  }
  // All primitive branches have no extra fields to strip.
  const allPrimitive = nonNull.every(
    (b) =>
      (b.type === "string" ||
        b.type === "number" ||
        b.type === "integer" ||
        b.type === "boolean") &&
      b.properties === undefined,
  );
  if (allPrimitive) return encodeFallback;

  // All object branches: either dispatch by literal `const` discriminator or project merged whitelist.
  if (nonNull.every((b) => isObjectBranch(b) && isJsonSchemaObject(b.properties))) {
    const discriminated: Array<{
      readonly checks: readonly { readonly key: string; readonly expected: unknown }[];
      readonly encode: JsonValueEncoder;
    }> = [];
    let canDiscriminate = true;
    for (let i = 0; i < nonNull.length; i++) {
      const b = nonNull[i]!;
      const props = b.properties as JsonSchema;
      const checks: { readonly key: string; readonly expected: unknown }[] = [];
      for (const k of Object.keys(props)) {
        const ps = props[k];
        if (isJsonSchemaObject(ps)) {
          if ("const" in ps && ps.const !== undefined) {
            checks.push({ key: k, expected: ps.const });
          } else if (Array.isArray(ps.enum) && ps.enum.length === 1) {
            checks.push({ key: k, expected: ps.enum[0] });
          }
        }
      }
      if (checks.length === 0) {
        canDiscriminate = false;
        break;
      }
      discriminated.push({
        checks,
        encode: compileValueEncoder(b, root, depth + 1, seenRefs),
      });
    }

    const mergedProps: Record<string, unknown> = {};
    let allowAdditional = false;
    for (let i = 0; i < nonNull.length; i++) {
      const b = nonNull[i]!;
      if (b.additionalProperties === true || isJsonSchemaObject(b.additionalProperties)) {
        allowAdditional = true;
      }
      const props = b.properties as JsonSchema;
      for (const k of Object.keys(props)) {
        if (!(k in mergedProps)) mergedProps[k] = props[k];
        else if (mergedProps[k] !== props[k]) mergedProps[k] = {};
      }
    }
    const mergedFallback = compileValueEncoder(
      {
        type: "object",
        properties: mergedProps,
        additionalProperties: allowAdditional,
      },
      root,
      depth + 1,
      seenRefs,
    );

    if (canDiscriminate) {
      const branchCount = discriminated.length;
      const dispatch = (raw: unknown): string | undefined => {
        if (allowsNull && raw === null) return "null";
        const obj = unwrapToJson(raw);
        if (typeof obj !== "object" || obj === null || Array.isArray(obj)) {
          return JSON.stringify(obj);
        }
        const rec = obj as Record<string, unknown>;
        for (let i = 0; i < branchCount; i++) {
          const entry = discriminated[i]!;
          let matched = true;
          for (let j = 0; j < entry.checks.length; j++) {
            const c = entry.checks[j]!;
            if (rec[c.key] !== c.expected) {
              matched = false;
              break;
            }
          }
          if (matched) return entry.encode(rec);
        }
        return mergedFallback(rec);
      };
      return dispatch;
    }
    return allowsNull ? (val) => (val === null ? "null" : mergedFallback(val)) : mergedFallback;
  }

  return encodeFallback;
}

function compileValueEncoder(
  schema: JsonSchema,
  root: JsonSchema,
  depth: number,
  seenRefs: ReadonlySet<string>,
): JsonValueEncoder {
  if (depth > 32) return encodeFallback;
  if (typeof schema.$ref === "string") {
    const ref = schema.$ref;
    if (seenRefs.has(ref)) return encodeFallback;
    const target = resolveLocalRef(ref, root);
    if (!target) return encodeFallback;
    const nextSeen = new Set(seenRefs);
    nextSeen.add(ref);
    return compileValueEncoder(target, root, depth + 1, nextSeen);
  }
  if (
    schema.not !== undefined ||
    schema.if !== undefined ||
    schema.patternProperties !== undefined
  ) {
    return encodeFallback;
  }
  if (Array.isArray(schema.allOf)) {
    const mergedProps: Record<string, unknown> = {};
    let allObjects = schema.allOf.length > 0;
    let allowAdditional = false;
    for (let i = 0; i < schema.allOf.length; i++) {
      let sub = schema.allOf[i];
      if (isJsonSchemaObject(sub) && typeof sub.$ref === "string" && !seenRefs.has(sub.$ref)) {
        sub = resolveLocalRef(sub.$ref, root);
      }
      if (!isJsonSchemaObject(sub) || !isObjectBranch(sub) || !isJsonSchemaObject(sub.properties)) {
        allObjects = false;
        break;
      }
      if (sub.additionalProperties === true || isJsonSchemaObject(sub.additionalProperties)) {
        allowAdditional = true;
      }
      for (const k of Object.keys(sub.properties)) {
        mergedProps[k] = sub.properties[k];
      }
    }
    if (!allObjects) return encodeFallback;
    return compileValueEncoder(
      {
        type: "object",
        properties: mergedProps,
        additionalProperties: allowAdditional,
      },
      root,
      depth + 1,
      seenRefs,
    );
  }
  if (Array.isArray(schema.anyOf)) {
    return compileUnionEncoder(schema.anyOf, root, depth, seenRefs);
  }
  if (Array.isArray(schema.oneOf)) {
    return compileUnionEncoder(schema.oneOf, root, depth, seenRefs);
  }

  const rawType = schema.type;
  if (Array.isArray(rawType)) {
    let hasNull = false;
    const others: unknown[] = [];
    for (let i = 0; i < rawType.length; i++) {
      if (rawType[i] === "null") hasNull = true;
      else others.push(rawType[i]);
    }
    if (others.length === 0) return hasNull ? encodeJsonNull : encodeFallback;
    if (others.length === 1 && typeof others[0] === "string") {
      const inner = compileValueEncoder({ ...schema, type: others[0] }, root, depth + 1, seenRefs);
      return hasNull ? (val) => (val === null ? "null" : inner(val)) : inner;
    }
    return encodeFallback;
  }

  if (rawType === "string") return encodeJsonString;
  if (rawType === "number" || rawType === "integer") return encodeJsonNumber;
  if (rawType === "boolean") return encodeJsonBoolean;
  if (rawType === "null") return encodeJsonNull;

  if (rawType === "array") {
    if (
      isJsonSchemaObject(schema.items) &&
      !Array.isArray(schema.items) &&
      schema.prefixItems === undefined
    ) {
      const encodeItem = compileValueEncoder(schema.items, root, depth + 1, seenRefs);
      return (raw: unknown): string | undefined => {
        const val = unwrapToJson(raw);
        if (!Array.isArray(val)) return JSON.stringify(val);
        const len = val.length;
        if (len === 0) return "[]";
        let out = "[";
        for (let i = 0; i < len; i++) {
          const enc = encodeItem(val[i]);
          if (i > 0) out += ",";
          out += enc === undefined ? "null" : enc;
        }
        return `${out}]`;
      };
    }
    return encodeFallback;
  }

  if (rawType === "object" || (rawType === undefined && isJsonSchemaObject(schema.properties))) {
    const propsObj = isJsonSchemaObject(schema.properties) ? schema.properties : undefined;
    const addl = schema.additionalProperties;

    // Whitelist object projector (strips undeclared properties in one pass, zero intermediate object allocation).
    if (propsObj !== undefined && (addl === undefined || addl === false)) {
      const props = compileObjectProperties(propsObj, root, depth, seenRefs);
      const count = props.length;
      if (count === 0) {
        return (raw: unknown): string | undefined => {
          const obj = unwrapToJson(raw);
          if (typeof obj !== "object" || obj === null || Array.isArray(obj)) {
            return JSON.stringify(obj);
          }
          return "{}";
        };
      }
      if (count === 1) {
        const p0 = props[0]!;
        const k0 = p0.key;
        const enc0 = p0.encode;
        const pf0 = `{${p0.prefixFirst}`;
        return (raw: unknown): string | undefined => {
          const obj = unwrapToJson(raw);
          if (typeof obj !== "object" || obj === null || Array.isArray(obj)) {
            return JSON.stringify(obj);
          }
          const v0 = (obj as Record<string, unknown>)[k0];
          if (v0 === undefined) return "{}";
          const e0 = enc0(v0);
          return e0 === undefined ? "{}" : `${pf0}${e0}}`;
        };
      }
      if (count === 2) {
        const p0 = props[0]!;
        const p1 = props[1]!;
        const k0 = p0.key;
        const k1 = p1.key;
        const enc0 = p0.encode;
        const enc1 = p1.encode;
        const pf0 = `{${p0.prefixFirst}`;
        const pf1Only = `{${p1.prefixFirst}`;
        const pn1 = p1.prefixNext;
        return (raw: unknown): string | undefined => {
          const obj = unwrapToJson(raw);
          if (typeof obj !== "object" || obj === null || Array.isArray(obj)) {
            return JSON.stringify(obj);
          }
          const rec = obj as Record<string, unknown>;
          const v0 = rec[k0];
          const e0 = v0 === undefined ? undefined : enc0(v0);
          const v1 = rec[k1];
          const e1 = v1 === undefined ? undefined : enc1(v1);
          if (e0 !== undefined) {
            return e1 !== undefined ? `${pf0}${e0}${pn1}${e1}}` : `${pf0}${e0}}`;
          }
          return e1 !== undefined ? `${pf1Only}${e1}}` : "{}";
        };
      }
      return (raw: unknown): string | undefined => {
        const obj = unwrapToJson(raw);
        if (typeof obj !== "object" || obj === null || Array.isArray(obj)) {
          return JSON.stringify(obj);
        }
        const rec = obj as Record<string, unknown>;
        let out = "";
        for (let i = 0; i < count; i++) {
          const p = props[i]!;
          const v = rec[p.key];
          if (v === undefined) continue;
          const enc = p.encode(v);
          if (enc === undefined) continue;
          out = out.length === 0 ? `{${p.prefixFirst}${enc}` : `${out}${p.prefixNext}${enc}`;
        }
        return out.length === 0 ? "{}" : `${out}}`;
      };
    }

    // Object with typed or boolean `additionalProperties = true`
    if (addl === true || isJsonSchemaObject(addl)) {
      const encodeExtra = isJsonSchemaObject(addl)
        ? compileValueEncoder(addl, root, depth + 1, seenRefs)
        : encodeFallback;
      const props =
        propsObj !== undefined ? compileObjectProperties(propsObj, root, depth, seenRefs) : [];
      const count = props.length;
      const known = count > 0 ? new Set(props.map((p) => p.key)) : undefined;
      if (count === 0 && !isJsonSchemaObject(addl)) return encodeFallback;
      return (raw: unknown): string | undefined => {
        const obj = unwrapToJson(raw);
        if (typeof obj !== "object" || obj === null || Array.isArray(obj)) {
          return JSON.stringify(obj);
        }
        const rec = obj as Record<string, unknown>;
        let out = "{";
        let first = true;
        for (let i = 0; i < count; i++) {
          const p = props[i]!;
          const v = rec[p.key];
          if (v === undefined) continue;
          const enc = p.encode(v);
          if (enc === undefined) continue;
          if (first) {
            out += p.prefixFirst + enc;
            first = false;
          } else {
            out += p.prefixNext + enc;
          }
        }
        const keys = Object.keys(rec);
        for (let i = 0; i < keys.length; i++) {
          const k = keys[i]!;
          if (known !== undefined && known.has(k)) continue;
          const v = rec[k];
          if (v === undefined) continue;
          const enc = encodeExtra(v);
          if (enc === undefined) continue;
          const prefix = `${JSON.stringify(k)}:`;
          if (first) {
            out += prefix + enc;
            first = false;
          } else {
            out += `,${prefix}${enc}`;
          }
        }
        return `${out}}`;
      };
    }

    return encodeFallback;
  }

  return encodeFallback;
}

export function compileJsonSchemaSerializer(jsonSchema: JsonSchema): JsonValueEncoder {
  return compileValueEncoder(jsonSchema, jsonSchema, 0, new Set());
}

function compileResponseValidatorFn(
  schema: HttpSchema,
): (value: unknown, ctx: HttpContext) => unknown {
  if (isStandardSchema(schema)) {
    const props = schema["~standard"];
    const fn = props.validate;
    return (value) => fn.call(props, value);
  }
  const adapter = schema as SchemaAdapter;
  const fn = adapter.validate;
  return (value, ctx) =>
    fn.call(adapter, value, { source: "response", request: ctx.request, route: ctx.route });
}

function unwrapValidatedResponse(res: unknown): unknown {
  if (!res || typeof res !== "object") {
    throw new HttpError(500, 'Schema adapter for "response" returned an invalid result.', {
      expose: false,
    });
  }
  if ("issues" in res && res.issues !== undefined) {
    throw new HttpError(500, "Response validation failed.", { expose: false });
  }
  if (!("value" in res)) {
    throw new HttpError(500, 'Schema adapter for "response" returned an invalid result.', {
      expose: false,
    });
  }
  return res.value;
}

interface CompiledStatusEntry {
  readonly encode: JsonValueEncoder;
  readonly validate: ((value: unknown, ctx: HttpContext) => unknown) | undefined;
}

export function compileResponseProcessor(
  responseSpec: HttpSchema | Readonly<Record<number, HttpSchema>> | undefined,
  mode: ResponseSchemaMode,
  explicitStatus: number | undefined,
  defaultStatus: number,
  sse: boolean,
): CompiledResponseProcessor | undefined {
  if (responseSpec === undefined || mode === "none" || sse) return undefined;

  const entries = new Map<number, CompiledStatusEntry>();
  let needsRuntimeValidation = false;

  const registerStatus = (status: number, schema: HttpSchema): void => {
    if (status === 204 || status === 304) return;
    const jsonSchema = extractJsonSchema(schema, "output");
    const encode =
      jsonSchema !== undefined ? compileJsonSchemaSerializer(jsonSchema) : encodeFallback;
    const shouldValidate = mode === "validate" || jsonSchema === undefined;
    if (shouldValidate) needsRuntimeValidation = true;
    entries.set(status, {
      encode,
      validate: shouldValidate ? compileResponseValidatorFn(schema) : undefined,
    });
  };

  if (isStandardSchema(responseSpec) || isSchemaAdapter(responseSpec)) {
    const targetStatus = explicitStatus ?? defaultStatus;
    if (targetStatus >= 200 && targetStatus !== 204 && targetStatus !== 304) {
      registerStatus(targetStatus, responseSpec);
    }
  } else {
    for (const [rawStatus, schema] of Object.entries(responseSpec)) {
      if (!/^[1-5]\d\d$/.test(rawStatus) || !schema) continue;
      registerStatus(Number(rawStatus), schema);
    }
  }

  if (entries.size === 0) return undefined;

  // Optimization for the 99% single-status case: avoid Map.get() on every request!
  let singleStatus = -1;
  let singleEntry: CompiledStatusEntry | undefined;
  if (entries.size === 1) {
    const first = entries.entries().next().value!;
    singleStatus = first[0];
    singleEntry = first[1];
  }

  const lookup =
    singleEntry !== undefined
      ? (status: number): CompiledStatusEntry | undefined =>
          status === singleStatus ? singleEntry : undefined
      : (status: number): CompiledStatusEntry | undefined => entries.get(status);

  if (!needsRuntimeValidation) {
    const syncSerializer: SyncResponseSerializer =
      singleEntry !== undefined
        ? (value, status) => (status === singleStatus ? singleEntry.encode(value) : null)
        : (value, status) => {
            const entry = entries.get(status);
            return entry === undefined ? null : entry.encode(value);
          };
    return { syncSerializer, processAndSerialize: undefined };
  }

  const settleValidatedResponse = (
    res: PromiseLike<unknown>,
    entry: CompiledStatusEntry,
  ): Promise<string | undefined> =>
    Promise.resolve(res).then((resolved) => entry.encode(unwrapValidatedResponse(resolved)));

  const processAndSerialize = (
    value: unknown,
    status: number,
    ctx: HttpContext,
  ): string | undefined | null | Promise<string | undefined | null> => {
    const entry = lookup(status);
    if (entry === undefined) return null;
    const validateFn = entry.validate;
    if (validateFn === undefined) return entry.encode(value);
    const res = validateFn(value, ctx);
    if (isThenable(res)) return settleValidatedResponse(res, entry);
    return entry.encode(unwrapValidatedResponse(res));
  };

  return { syncSerializer: undefined, processAndSerialize };
}
