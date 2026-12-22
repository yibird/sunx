// @sunxjs/transform-ignore
import {
  createBodyOnlyHandlerInput,
  createParamsOnlyHandlerInput,
  createParamsQueryHandlerInput,
  createQueryOnlyHandlerInput,
  type RequestContext,
} from "../context/index.ts";
import { HttpError, HttpValidationError } from "../errors.ts";
import type { HttpContext } from "../types.ts";
import {
  BodyDecodeError,
  decodeBody,
  headersToObj,
  normalizeIssue,
  readQueryObj,
} from "./input-parsers.ts";
import { isStandardSchema } from "./schema.ts";
import type {
  HttpSchema,
  HttpValidationIssue,
  MultipartLimits,
  RouteInput,
  RouteInputSchemas,
  SchemaAdapter,
  SchemaIssue,
  SchemaSource,
} from "./types.ts";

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
const VALIDATION_ERR_HEADERS = { "content-type": "application/json; charset=utf-8" } as const;

function buildValidationErrorResponse(issues: readonly HttpValidationIssue[]): Response {
  return new Response(
    JSON.stringify({
      statusCode: 400,
      message: "Request validation failed",
      details: { issues },
    }),
    { status: 400, headers: VALIDATION_ERR_HEADERS },
  );
}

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

/**
 * Cold async continuation entered only when a schema returns a thenable or a `body` schema must
 * await request body decoding. Accumulates issues across all remaining sources before throwing.
 */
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
      body = await decodeBody(ctx.request, preserveRawBody, limits, ctx);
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

/**
 * Compiles route input schemas (`params`, `query`, `headers`, `body`) into a single validation fn.
 * Issue arrays are allocated lazily only when validation fails; multi-source failures collect
 * issues from every declared source before throwing `400`.
 */
export function compileRouteValidator(
  schemas: RouteInputSchemas,
): (ctx: HttpContext) => RouteInput | Promise<RouteInput> {
  const pFn = schemas.params ? compileSourceValidator(schemas.params, "params") : undefined;
  const qFn = schemas.query ? compileSourceValidator(schemas.query, "query") : undefined;
  const hFn = schemas.headers ? compileSourceValidator(schemas.headers, "headers") : undefined;
  const bFn = schemas.body ? compileSourceValidator(schemas.body, "body") : undefined;
  const preserveRaw = schemas.preserveRawBody;
  const limits = schemas.limits;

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

/**
 * Single-Promise specialized invoker for `body`-only routes (`POST` / `PUT` / `PATCH`).
 * Decodes body, validates schema, builds lazy-`valid` `HandlerBodyInput`, and invokes `handlerFn`
 * inside one async frame—eliminating `.then()` Promise chaining, closure allocation, and `{ body }` wrapper alloc.
 */
export function compileBodyOnlyRouteInvoker(
  schemas: RouteInputSchemas,
  handlerFn: (input: HttpContext) => unknown,
  directValidationResponse = false,
): (ctx: RequestContext) => Promise<unknown> {
  const bFn = compileSourceValidator(schemas.body!, "body");
  const preserveRawBody = schemas.preserveRawBody;
  const limits = schemas.limits;
  return async (ctx: RequestContext): Promise<unknown> => {
    let body: unknown;
    try {
      body = await decodeBody(ctx.request, preserveRawBody, limits, ctx);
    } catch (cause) {
      if (cause instanceof HttpError) throw cause;
      const issues: readonly HttpValidationIssue[] = [
        {
          source: "body",
          message: cause instanceof BodyDecodeError ? cause.message : "Invalid request body",
        },
      ];
      if (directValidationResponse) return buildValidationErrorResponse(issues);
      throw new HttpValidationError(issues);
    }
    let res = bFn(body, ctx);
    if (isThenable(res)) res = await res;
    if (!res || typeof res !== "object") throw invalidAdapterError("body");
    const rawIssues = (res as { issues?: unknown }).issues;
    if (rawIssues !== undefined) {
      const issues = collectIssues(rawIssues, "body", undefined);
      if (directValidationResponse) return buildValidationErrorResponse(issues);
      throw new HttpValidationError(issues);
    }
    const val = (res as { value?: unknown }).value;
    if (val === undefined && !("value" in res)) throw invalidAdapterError("body");
    return handlerFn(createBodyOnlyHandlerInput(ctx, val));
  };
}

/**
 * Direct zero-`RouteInput`-allocation invoker for common `params` / `query` / `params + query` routes.
 * Passes validated values straight into `HandlerInput` (constructing `ctx.valid` lazily only on access).
 */
export function compileSyncInputRouteInvoker(
  schemas: RouteInputSchemas,
  handlerFn: (input: HttpContext) => unknown,
  mkFallbackInput: (ctx: RequestContext, input: RouteInput) => HttpContext,
  directValidationResponse = false,
): ((ctx: RequestContext) => unknown) | undefined {
  if (schemas.body !== undefined || schemas.headers !== undefined) return undefined;
  const pFn = schemas.params ? compileSourceValidator(schemas.params, "params") : undefined;
  const qFn = schemas.query ? compileSourceValidator(schemas.query, "query") : undefined;

  if (pFn !== undefined && qFn === undefined) {
    return (ctx: RequestContext): unknown => {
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
        ).then((inp) => handlerFn(mkFallbackInput(ctx, inp)));
      }
      if (!r0 || typeof r0 !== "object") throw invalidAdapterError("params");
      const rawIssues = (r0 as { issues?: unknown }).issues;
      if (rawIssues !== undefined) {
        const issues = collectIssues(rawIssues, "params", undefined);
        if (directValidationResponse) return buildValidationErrorResponse(issues);
        throw new HttpValidationError(issues);
      }
      const v0 = (r0 as { value?: unknown }).value;
      if (v0 === undefined && !("value" in r0)) throw invalidAdapterError("params");
      return handlerFn(createParamsOnlyHandlerInput(ctx, v0));
    };
  }

  if (pFn === undefined && qFn !== undefined) {
    return (ctx: RequestContext): unknown => {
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
        ).then((inp) => handlerFn(mkFallbackInput(ctx, inp)));
      }
      if (!r1 || typeof r1 !== "object") throw invalidAdapterError("query");
      const rawIssues = (r1 as { issues?: unknown }).issues;
      if (rawIssues !== undefined) {
        const issues = collectIssues(rawIssues, "query", undefined);
        if (directValidationResponse) return buildValidationErrorResponse(issues);
        throw new HttpValidationError(issues);
      }
      const v1 = (r1 as { value?: unknown }).value;
      if (v1 === undefined && !("value" in r1)) throw invalidAdapterError("query");
      return handlerFn(createQueryOnlyHandlerInput(ctx, v1));
    };
  }

  if (pFn !== undefined && qFn !== undefined) {
    return (ctx: RequestContext): unknown => {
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
        ).then((inp) => handlerFn(mkFallbackInput(ctx, inp)));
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
        ).then((inp) => handlerFn(mkFallbackInput(ctx, inp)));
      }
      if (!r1 || typeof r1 !== "object") throw invalidAdapterError("query");
      const iss1 = (r1 as { issues?: unknown }).issues;
      if (iss1 !== undefined) {
        issues = collectIssues(iss1, "query", issues);
      }
      if (issues !== undefined) {
        if (directValidationResponse) return buildValidationErrorResponse(issues);
        throw new HttpValidationError(issues);
      }
      const v1 = (r1 as { value?: unknown }).value;
      if (v1 === undefined && !("value" in r1)) throw invalidAdapterError("query");
      return handlerFn(createParamsQueryHandlerInput(ctx, v0, v1));
    };
  }

  return undefined;
}

/** One-shot helper compiling and executing `schemas` against `ctx`. */
export function validateRouteInput(
  schemas: RouteInputSchemas,
  ctx: HttpContext,
): RouteInput | Promise<RouteInput> {
  return compileRouteValidator(schemas)(ctx);
}
