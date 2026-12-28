// @sunxjs/transform-ignore
import { isArray, isThenableObject } from "@sunxjs/core/internal";
import {
  createBodyOnlyHandlerInput,
  createParamsOnlyHandlerInput,
  createParamsQueryHandlerInput,
  createQueryOnlyHandlerInput,
  type RequestContext,
} from "../context/index.ts";
import { HttpError, HttpValidationError } from "../errors/index.ts";
import type { HttpContext } from "../types.ts";
import {
  BodyDecodeError,
  decodeBody,
  headersToObj,
  normalizeIssue,
  readQueryObj,
} from "./input-parsers.ts";
import {
  DEFAULT_ROUTE_POOL_MAX,
  trimFreelist,
  type PoolRegistry,
} from "../server/pool-registry.ts";
import { FAST_SCHEMA_CHECK, isStandardSchema } from "./schema.ts";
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
  if (!isArray(rawIssues) || rawIssues.length === 0) {
    target.push({ source, message: "Validation failed" });
  } else {
    for (let i = 0; i < rawIssues.length; i++) {
      target.push(normalizeIssue(rawIssues[i] as SchemaIssue | undefined, source));
    }
  }
  return target;
}

function applyValidationResult(
  res: unknown,
  source: SchemaSource,
  input: Record<string, unknown>,
  issues: HttpValidationIssue[] | undefined,
): HttpValidationIssue[] | undefined {
  if (!res || typeof res !== "object") throw invalidAdapterError(source);
  const rawIssues = (res as { issues?: unknown }).issues;
  if (rawIssues !== undefined) {
    return collectIssues(rawIssues, source, issues);
  }
  const val = (res as { value?: unknown }).value;
  if (val === undefined && !("value" in res)) throw invalidAdapterError(source);
  input[source] = val;
  return issues;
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
  let issues = initialIssues;
  if (pending !== undefined && pendingSource !== undefined) {
    issues = applyValidationResult(await pending, pendingSource, input, issues);
  }
  if (startIdx <= 1 && qFn !== undefined) {
    const result = qFn(readQueryObj(ctx), ctx);
    issues = applyValidationResult(
      isThenableObject(result) ? await result : result,
      "query",
      input,
      issues,
    );
  }
  if (startIdx <= 2 && hFn !== undefined) {
    const result = hFn(headersToObj(ctx.headers), ctx);
    issues = applyValidationResult(
      isThenableObject(result) ? await result : result,
      "headers",
      input,
      issues,
    );
  }
  if (bFn !== undefined) {
    let body: unknown;
    let ok = true;
    try {
      body = await decodeBody(ctx.request, preserveRawBody, limits, ctx);
    } catch (cause) {
      if (cause instanceof HttpError) throw cause;
      ok = false;
      (issues ??= []).push({
        source: "body",
        message: cause instanceof BodyDecodeError ? cause.message : "Invalid request body",
      });
    }
    if (ok) {
      const result = bFn(body, ctx);
      issues = applyValidationResult(
        isThenableObject(result) ? await result : result,
        "body",
        input,
        issues,
      );
    }
  }
  if (issues !== undefined) throw new HttpValidationError(issues);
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
    let issues: HttpValidationIssue[] | undefined;
    if (pFn !== undefined) {
      const r0 = pFn(ctx.params, ctx);
      if (isThenableObject(r0)) {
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
          issues,
        );
      }
      issues = applyValidationResult(r0, "params", input, issues);
    }
    if (qFn !== undefined) {
      const r1 = qFn(readQueryObj(ctx), ctx);
      if (isThenableObject(r1)) {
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
          issues,
        );
      }
      issues = applyValidationResult(r1, "query", input, issues);
    }
    if (hFn !== undefined) {
      const r2 = hFn(headersToObj(ctx.headers), ctx);
      if (isThenableObject(r2)) {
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
          issues,
        );
      }
      issues = applyValidationResult(r2, "headers", input, issues);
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
        issues,
      );
    }
    if (issues !== undefined) throw new HttpValidationError(issues);
    return input as RouteInput;
  };
}

type FastCheckFn = (value: unknown) => boolean;

function getFastCheck(schema: HttpSchema | undefined): FastCheckFn | undefined {
  if (!schema || typeof schema !== "object") return undefined;
  const fn = (schema as unknown as Record<symbol, unknown>)[FAST_SCHEMA_CHECK];
  return typeof fn === "function" ? (fn as FastCheckFn) : undefined;
}

export interface BodyInvokerPoolOptions {
  readonly maxSize: number;
  readonly registry?: PoolRegistry;
}

interface BodyInvokeSlot {
  ctx: RequestContext | undefined;
  free: BodyInvokeSlot | undefined;
  readonly onOk: (body: unknown) => unknown;
  readonly onErr: (cause: unknown) => unknown;
}

/**
 * Zero-`JSAsyncGenerator` pooled `.then()` invoker for `body`-only routes (`POST` / `PUT` / `PATCH`).
 * Uses optional `[FAST_SCHEMA_CHECK]` (e.g. TypeBox without transforms) to bypass `{ value }` wrapper
 * allocation when the decoded body already satisfies the schema verbatim.
 */
export function compileBodyOnlyRouteInvoker(
  schemas: RouteInputSchemas,
  handlerFn: (input: HttpContext) => unknown,
  directValidationResponse = false,
  poolOpts?: BodyInvokerPoolOptions,
): (ctx: RequestContext) => unknown {
  const bSchema = schemas.body!;
  const bFn = compileSourceValidator(bSchema, "body");
  const fastCheck = getFastCheck(bSchema);
  const preserveRawBody = schemas.preserveRawBody;
  const limits = schemas.limits;
  const maxSize = poolOpts?.maxSize ?? DEFAULT_ROUTE_POOL_MAX;

  const handleValidated = (ctx: RequestContext, res: unknown): unknown => {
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

  let poolHead: BodyInvokeSlot | undefined;
  let poolSize = 0;
  poolOpts?.registry?.register((keep) => {
    const trimmed = trimFreelist(poolHead, keep);
    poolHead = trimmed.head;
    poolSize = trimmed.size;
  });

  const release = (s: BodyInvokeSlot): void => {
    s.ctx = undefined;
    if (poolSize < maxSize) {
      s.free = poolHead;
      poolHead = s;
      poolSize++;
    }
  };

  const createSlot = (): BodyInvokeSlot => {
    const slot: BodyInvokeSlot = {
      ctx: undefined,
      free: undefined,
      onOk: (body: unknown): unknown => {
        const ctx = slot.ctx!;
        release(slot);
        if (fastCheck !== undefined && fastCheck(body)) {
          return handlerFn(createBodyOnlyHandlerInput(ctx, body));
        }
        const res = bFn(body, ctx);
        if (isThenableObject(res)) {
          return Promise.resolve(res).then((resolved) => handleValidated(ctx, resolved));
        }
        return handleValidated(ctx, res);
      },
      onErr: (cause: unknown): unknown => {
        release(slot);
        if (cause instanceof HttpError) throw cause;
        const issues: readonly HttpValidationIssue[] = [
          {
            source: "body",
            message: cause instanceof BodyDecodeError ? cause.message : "Invalid request body",
          },
        ];
        if (directValidationResponse) return buildValidationErrorResponse(issues);
        throw new HttpValidationError(issues);
      },
    };
    return slot;
  };

  return (ctx: RequestContext): unknown => {
    let slot = poolHead;
    if (slot !== undefined) {
      poolHead = slot.free;
      slot.free = undefined;
      poolSize--;
    } else {
      slot = createSlot();
    }
    slot.ctx = ctx;
    return decodeBody(ctx.request, preserveRawBody, limits, ctx).then(slot.onOk, slot.onErr);
  };
}

/**
 * Direct zero-`RouteInput`-allocation invoker for common `params` / `query` / `params + query` routes.
 * Passes validated values straight into `HandlerInput` and leverages `[FAST_SCHEMA_CHECK]` when present.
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
  const pFast = getFastCheck(schemas.params);
  const qFast = getFastCheck(schemas.query);

  if (pFn === undefined || qFn === undefined) {
    const validate = pFn ?? qFn;
    if (!validate) return undefined;
    const fast = pFn ? pFast : qFast;
    const source = pFn ? "params" : "query";
    const makeInput = pFn ? createParamsOnlyHandlerInput : createQueryOnlyHandlerInput;
    return (ctx: RequestContext): unknown => {
      const raw = pFn ? ctx.params : readQueryObj(ctx);
      if (fast !== undefined && fast(raw)) {
        return handlerFn(makeInput(ctx, raw));
      }
      const result = validate(raw, ctx);
      if (isThenableObject(result)) {
        return finishCompiledValidationAsync(
          result,
          source,
          undefined,
          undefined,
          undefined,
          undefined,
          undefined,
          ctx,
          3,
          {},
          undefined,
        ).then((inp) => handlerFn(mkFallbackInput(ctx, inp)));
      }
      if (!result || typeof result !== "object") throw invalidAdapterError(source);
      const rawIssues = (result as { issues?: unknown }).issues;
      if (rawIssues !== undefined) {
        const issues = collectIssues(rawIssues, source, undefined);
        if (directValidationResponse) return buildValidationErrorResponse(issues);
        throw new HttpValidationError(issues);
      }
      const value = (result as { value?: unknown }).value;
      if (value === undefined && !("value" in result)) throw invalidAdapterError(source);
      return handlerFn(makeInput(ctx, value));
    };
  }

  return (ctx: RequestContext): unknown => {
    let issues: HttpValidationIssue[] | undefined;
    let v0: unknown;
    const rawParams = ctx.params;
    if (pFast !== undefined && pFast(rawParams)) {
      v0 = rawParams;
    } else {
      const r0 = pFn(rawParams, ctx);
      if (isThenableObject(r0)) {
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
      const iss0 = (r0 as { issues?: unknown }).issues;
      if (iss0 !== undefined) {
        issues = collectIssues(iss0, "params", undefined);
      } else {
        v0 = (r0 as { value?: unknown }).value;
        if (v0 === undefined && !("value" in r0)) throw invalidAdapterError("params");
      }
    }

    const rawQuery = readQueryObj(ctx);
    if (issues === undefined && qFast !== undefined && qFast(rawQuery)) {
      return handlerFn(createParamsQueryHandlerInput(ctx, v0, rawQuery));
    }
    const r1 = qFn(rawQuery, ctx);
    if (isThenableObject(r1)) {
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

/** One-shot helper compiling and executing `schemas` against `ctx`. */
export function validateRouteInput(
  schemas: RouteInputSchemas,
  ctx: HttpContext,
): RouteInput | Promise<RouteInput> {
  return compileRouteValidator(schemas)(ctx);
}
