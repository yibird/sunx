// @sunxjs/transform-ignore
import type { BunRequest } from "bun";
import { HttpDefinitionError, HttpError, HttpStatus, HttpValidationError } from "./errors.ts";
import type { HttpStatusCode } from "./errors.ts";
import type { HttpContext, RouteInfo } from "./types.ts";

export type JsonSchema = Readonly<Record<string, unknown>>;
export type SchemaSource = "params" | "query" | "headers" | "body";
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
  readonly source: SchemaSource;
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
export interface RouteSchemas {
  readonly params?: HttpSchema;
  readonly query?: HttpSchema;
  readonly headers?: HttpSchema;
  readonly body?: HttpSchema;
  readonly response?: HttpSchema | Readonly<Record<number, HttpSchema>>;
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

function jsonSchemaOf(schema: HttpSchema | undefined): JsonSchema | undefined {
  if (schema === undefined) return undefined;
  if (isSchemaAdapter(schema)) return schema.jsonSchema;
  if (!isStandardSchema(schema)) return undefined;
  const conv = (schema["~standard"] as { jsonSchema?: unknown }).jsonSchema;
  if (
    !conv ||
    typeof conv !== "object" ||
    typeof (conv as StandardJsonSchemaConverter).input !== "function"
  )
    return undefined;
  try {
    const val = (conv as StandardJsonSchemaConverter).input({ target: "draft-2020-12" });
    return val && typeof val === "object" && !Array.isArray(val) ? val : undefined;
  } catch {
    return undefined;
  }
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
    const val = jsonSchemaOf(schemas[s]);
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
  if (!req.headers.get("transfer-encoding") && req.headers.get("content-length")?.trim() === "0")
    return undefined;
  const src = preserveRaw === true ? req.clone() : req;
  const ct = (req.headers.get("content-type") ?? "").split(";", 1)[0]!.trim().toLowerCase();
  if (ct === "application/json" || ct.endsWith("+json")) {
    const fallback = src.clone();
    try {
      const parsed = await src.json();
      void fallback.body?.cancel().catch(() => undefined);
      return parsed;
    } catch {
      const raw = await fallback.text().catch(() => {
        throw new BodyDecodeError("Invalid request body: unable to read JSON payload.");
      });
      if (!raw.trim()) return undefined;
      throw new BodyDecodeError("Invalid request body: malformed JSON.");
    }
  }
  if (ct === "application/x-www-form-urlencoded" || ct === "multipart/form-data") {
    const fd = await src.formData().catch(() => {
      throw new BodyDecodeError("Invalid request body: malformed form data.");
    });
    const entries = fd as unknown as Iterable<readonly [string, unknown]>;
    if (ct === "multipart/form-data" && limits !== undefined)
      enforceMultipartLimits(entries, limits);
    return entriesToObj(entries);
  }
  if (ct === "application/octet-stream") {
    return new Uint8Array(
      await src.arrayBuffer().catch(() => {
        throw new BodyDecodeError("Invalid request body: unable to read binary payload.");
      }),
    );
  }
  return src.text().catch(() => {
    throw new BodyDecodeError("Invalid request body: unable to read text payload.");
  });
}

const isThenable = (v: unknown): v is PromiseLike<unknown> =>
  typeof v === "object" && v !== null && typeof (v as { then?: unknown }).then === "function";

function applyValidationResult(
  res: unknown,
  source: SchemaSource,
  input: Record<string, unknown>,
  issues: HttpValidationIssue[],
): void {
  if (!res || typeof res !== "object") {
    throw new HttpError(500, `Schema adapter for "${source}" returned an invalid result.`, {
      expose: false,
    });
  }
  if ("issues" in res && res.issues !== undefined) {
    if (!Array.isArray(res.issues) || !res.issues.length)
      issues.push({ source, message: "Validation failed" });
    else for (const iss of res.issues) issues.push(normalizeIssue(iss, source));
    return;
  }
  if (!("value" in res)) {
    throw new HttpError(500, `Schema adapter for "${source}" returned an invalid result.`, {
      expose: false,
    });
  }
  input[source] = res.value;
}

function validateSourceStep(
  schema: HttpSchema,
  value: unknown,
  ctx: HttpContext,
  source: SchemaSource,
  input: Record<string, unknown>,
  issues: HttpValidationIssue[],
): Promise<void> | undefined {
  const res = isStandardSchema(schema)
    ? schema["~standard"].validate(value)
    : (schema as SchemaAdapter).validate(value, {
        source,
        request: ctx.request,
        route: ctx.route,
      });
  if (isThenable(res)) {
    return Promise.resolve(res).then((resolved) =>
      applyValidationResult(resolved, source, input, issues),
    );
  }
  applyValidationResult(res, source, input, issues);
  return undefined;
}

async function finishValidationAsync(
  pending: Promise<void> | undefined,
  schemas: RouteInputSchemas,
  ctx: HttpContext,
  startIdx: number,
  input: Record<string, unknown>,
  issues: HttpValidationIssue[],
): Promise<RouteInput> {
  if (pending !== undefined) await pending;
  if (startIdx <= 1 && schemas.query) {
    const p = validateSourceStep(
      schemas.query,
      entriesToObj(ctx.query),
      ctx,
      "query",
      input,
      issues,
    );
    if (p !== undefined) await p;
  }
  if (startIdx <= 2 && schemas.headers) {
    const p = validateSourceStep(
      schemas.headers,
      headersToObj(ctx.headers),
      ctx,
      "headers",
      input,
      issues,
    );
    if (p !== undefined) await p;
  }
  if (schemas.body) {
    let body: unknown;
    let ok = true;
    try {
      body = await decodeBody(ctx.request, schemas.preserveRawBody, schemas.limits);
    } catch (cause) {
      if (cause instanceof HttpError) throw cause;
      ok = false;
      issues.push({
        source: "body",
        message: cause instanceof BodyDecodeError ? cause.message : "Invalid request body",
      });
    }
    if (ok) {
      const p = validateSourceStep(schemas.body, body, ctx, "body", input, issues);
      if (p !== undefined) await p;
    }
  }
  if (issues.length) throw new HttpValidationError(issues);
  return input as RouteInput;
}

export function validateRouteInput(
  schemas: RouteInputSchemas,
  ctx: HttpContext,
): RouteInput | Promise<RouteInput> {
  const input: Record<string, unknown> = {};
  const issues: HttpValidationIssue[] = [];
  if (schemas.params) {
    const p = validateSourceStep(schemas.params, ctx.params, ctx, "params", input, issues);
    if (p !== undefined) return finishValidationAsync(p, schemas, ctx, 1, input, issues);
  }
  if (schemas.query) {
    const p = validateSourceStep(
      schemas.query,
      entriesToObj(ctx.query),
      ctx,
      "query",
      input,
      issues,
    );
    if (p !== undefined) return finishValidationAsync(p, schemas, ctx, 2, input, issues);
  }
  if (schemas.headers) {
    const p = validateSourceStep(
      schemas.headers,
      headersToObj(ctx.headers),
      ctx,
      "headers",
      input,
      issues,
    );
    if (p !== undefined) return finishValidationAsync(p, schemas, ctx, 3, input, issues);
  }
  if (schemas.body) {
    return finishValidationAsync(undefined, schemas, ctx, 3, input, issues);
  }
  if (issues.length) throw new HttpValidationError(issues);
  return input as RouteInput;
}
