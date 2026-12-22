// @sunxjs/transform-ignore
import { peek } from "bun";
import type { ModuleRef } from "@sunxjs/core";
import { isThenableObject } from "@sunxjs/core/internal";
import {
  compileHandlerInputFactory,
  createRouteContextTemplate,
  type RequestContext,
} from "../context/index.ts";
import { defaultStatusFor, HttpDefinitionError } from "../errors/index.ts";
import { composeMiddleware, usesBodyLimit, type MiddlewareHandler } from "../middleware/index.ts";
import {
  buildSerializedJsonResponse,
  normalizeResult,
  prepareResponseHeaders,
} from "../routing/response.ts";
import type { DiscoveredRoute } from "../routing/types.ts";
import { SseStream } from "../sse/stream.ts";
import type { HttpContext, HttpMiddleware } from "../types.ts";
import {
  assertRouteSchemas,
  compileBodyOnlyRouteInvoker,
  compileResponseProcessor,
  compileRouteValidator,
  compileSyncInputRouteInvoker,
  type RouteInput,
} from "../validation/index.ts";
import type { ServerCompileDeps } from "./compiler.ts";
import { RouteRuntimeRecord, type RouteRuntime } from "./types.ts";

/**
 * Compiles one discovered controller route into its monomorphic `RouteRuntimeRecord`.
 *
 * Dispatch tier selection:
 * - **Tier 1 (`invokeZero`)**: no middleware, not SSE, no input schema, no ctx-dependent response
 *   validator, and handler ignores `ctx`.
 * - **Tier 2 (`fast`)**: no middleware, not SSE (may include sync or async input schemas and
 *   response validation via `effectiveInvoke`). Skips `composeMiddleware` and `RequestTracker`
 *   on synchronous hits.
 * - **Tier 3 (`chain`)**: routes with middleware or SSE.
 */
export function buildRouteRuntime(
  deps: ServerCompileDeps,
  moduleRef: ModuleRef,
  route: DiscoveredRoute,
  mw: readonly HttpMiddleware[],
  timeoutMs: number | undefined,
): RouteRuntime {
  const timeout = route.sse ? 0 : (timeoutMs ?? deps.timeout);
  if (!Number.isFinite(timeout) || timeout < 0)
    throw new HttpDefinitionError("Route timeout must be a non-negative number.");
  const schemas = route.schemas;
  assertRouteSchemas(schemas);
  const hasInputSchema = !!(
    schemas &&
    (schemas.params || schemas.query || schemas.headers || schemas.body)
  );
  const isSse = route.sse;
  const handlerFn = route.handler;
  const zeroArgFn = route.zeroArgHandler;
  const status = route.info.status;
  const defaultStatus = isSse ? 200 : defaultStatusFor(route.info.method);
  const preparedHeaders = prepareResponseHeaders(route.responseHeaders);
  const effectiveResponseMode = schemas?.responseMode ?? deps.responseMode;
  const compiledResponse = compileResponseProcessor(
    schemas?.response,
    effectiveResponseMode,
    status,
    defaultStatus,
    isSse,
  );
  const syncResponseSerializer = compiledResponse?.syncSerializer;
  const asyncResponseProcessor = compiledResponse?.processAndSerialize;
  const respUsesCtx = compiledResponse?.usesContext === true;
  const hasParamsSchema = !!schemas?.params;
  const hasQuerySchema = !!schemas?.query;
  const hasHeadersSchema = !!schemas?.headers;
  const hasBodySchema = !!schemas?.body;
  const isBodyOnlySchema =
    hasBodySchema && !hasParamsSchema && !hasQuerySchema && !hasHeadersSchema;
  const makeHandlerInput = hasInputSchema
    ? compileHandlerInputFactory(hasParamsSchema, hasQuerySchema, hasHeadersSchema, hasBodySchema)
    : undefined;
  const directValidationResponse =
    !isSse && deps.options.onError === undefined && deps.currentErrorFilter === undefined;
  const compiledValidator =
    hasInputSchema && schemas && !isBodyOnlySchema ? compileRouteValidator(schemas) : undefined;
  const bodyOnlyInvoker =
    isBodyOnlySchema && schemas
      ? compileBodyOnlyRouteInvoker(schemas, handlerFn, directValidationResponse)
      : undefined;
  const syncInputInvoker =
    hasInputSchema && schemas && zeroArgFn === undefined && makeHandlerInput !== undefined
      ? compileSyncInputRouteInvoker(schemas, handlerFn, makeHandlerInput, directValidationResponse)
      : undefined;
  const fast = mw.length === 0 && !isSse;

  const applyFastResponseValidation =
    fast && asyncResponseProcessor !== undefined
      ? (out: unknown, ctx: HttpContext): unknown => {
          if (out instanceof Response || out instanceof SseStream) return out;
          const resolvedStatus =
            out === null || out === undefined ? (status ?? 204) : (status ?? defaultStatus);
          if (resolvedStatus === 204 || resolvedStatus === 304) return out;
          const serialized = asyncResponseProcessor(out, resolvedStatus, ctx);
          if (isThenableObject(serialized)) {
            return Promise.resolve(serialized).then((body) =>
              body === null
                ? normalizeResult(out as never, preparedHeaders, status, defaultStatus)
                : buildSerializedJsonResponse(body, resolvedStatus, preparedHeaders),
            );
          }
          return serialized === null
            ? out
            : buildSerializedJsonResponse(serialized, resolvedStatus, preparedHeaders);
        }
      : undefined;

  const wrapFastResult =
    applyFastResponseValidation !== undefined
      ? (raw: unknown, ctx: HttpContext): unknown =>
          isThenableObject(raw)
            ? Promise.resolve(raw).then((v) => applyFastResponseValidation(v, ctx))
            : applyFastResponseValidation(raw, ctx)
      : undefined;

  let effectiveZeroArgFn = fast && !hasInputSchema ? zeroArgFn : undefined;
  if (effectiveZeroArgFn !== undefined && applyFastResponseValidation !== undefined) {
    if (respUsesCtx) {
      effectiveZeroArgFn = undefined;
    } else {
      const baseZero = effectiveZeroArgFn;
      effectiveZeroArgFn = () => {
        const raw = baseZero();
        return isThenableObject(raw)
          ? Promise.resolve(raw).then((v) => applyFastResponseValidation(v, undefined as never))
          : applyFastResponseValidation(raw, undefined as never);
      };
    }
  }

  let effectiveInvoke: (input: HttpContext) => unknown = handlerFn;
  if (fast) {
    if (bodyOnlyInvoker !== undefined) {
      effectiveInvoke =
        wrapFastResult !== undefined
          ? (ctx) => wrapFastResult(bodyOnlyInvoker(ctx as RequestContext), ctx)
          : (ctx) => bodyOnlyInvoker(ctx as RequestContext);
    } else if (syncInputInvoker !== undefined) {
      effectiveInvoke =
        wrapFastResult !== undefined
          ? (ctx) => wrapFastResult(syncInputInvoker(ctx as RequestContext), ctx)
          : (ctx) => syncInputInvoker(ctx as RequestContext);
    } else if (compiledValidator !== undefined) {
      if (zeroArgFn !== undefined) {
        const settleZero = (validated: PromiseLike<RouteInput>): Promise<unknown> =>
          Promise.resolve(validated).then(() => zeroArgFn());
        const baseInvoke = (ctx: HttpContext) => {
          const validated = compiledValidator(ctx);
          return isThenableObject(validated) ? settleZero(validated) : zeroArgFn();
        };
        effectiveInvoke =
          wrapFastResult !== undefined ? (ctx) => wrapFastResult(baseInvoke(ctx), ctx) : baseInvoke;
      } else {
        const mkInp = makeHandlerInput!;
        const settleInput = (
          validated: PromiseLike<RouteInput>,
          ctx: RequestContext,
        ): Promise<unknown> => Promise.resolve(validated).then((inp) => handlerFn(mkInp(ctx, inp)));
        const baseInvoke = (ctx: HttpContext) => {
          const validated = compiledValidator(ctx);
          return isThenableObject(validated)
            ? settleInput(validated, ctx as RequestContext)
            : handlerFn(mkInp(ctx as RequestContext, validated));
        };
        effectiveInvoke =
          wrapFastResult !== undefined ? (ctx) => wrapFastResult(baseInvoke(ctx), ctx) : baseInvoke;
      }
    } else if (wrapFastResult !== undefined) {
      effectiveInvoke = (ctx) => wrapFastResult(handlerFn(ctx), ctx);
    }
  }

  let chain: MiddlewareHandler | undefined;
  if (!fast) {
    const respond = (ctx: HttpContext, res: unknown): Response | Promise<Response> => {
      if (!isSse && res instanceof Response) return res;
      const out = isSse
        ? deps.prepareSse(res, ctx as RequestContext, preparedHeaders?.raw)
        : res instanceof SseStream
          ? deps.trackSse(res, ctx as RequestContext, preparedHeaders?.raw)
          : res;
      if (
        asyncResponseProcessor !== undefined &&
        !(out instanceof Response) &&
        !(out instanceof SseStream)
      ) {
        const resolvedStatus =
          out === null || out === undefined ? (status ?? 204) : (status ?? defaultStatus);
        if (resolvedStatus !== 204 && resolvedStatus !== 304) {
          const serialized = asyncResponseProcessor(out, resolvedStatus, ctx);
          if (isThenableObject(serialized)) {
            return Promise.resolve(serialized).then((body) =>
              body === null
                ? normalizeResult(out as never, preparedHeaders, status, defaultStatus)
                : buildSerializedJsonResponse(body, resolvedStatus, preparedHeaders),
            );
          }
          if (serialized !== null) {
            return buildSerializedJsonResponse(serialized, resolvedStatus, preparedHeaders);
          }
        }
      }
      return normalizeResult(
        out as never,
        preparedHeaders,
        status,
        defaultStatus,
        syncResponseSerializer,
      );
    };
    const catchRespond = (out: Promise<Response>, ctx: HttpContext): Promise<Response> =>
      out.catch((e) => deps.mapError(e, ctx));
    const finishRespond = (ctx: HttpContext, val: unknown): Response | Promise<Response> => {
      try {
        const out = respond(ctx, val);
        return out instanceof Promise ? catchRespond(out, ctx) : out;
      } catch (e) {
        return deps.mapError(e, ctx);
      }
    };
    const settleThenableRespond = (
      res: PromiseLike<unknown>,
      ctx: HttpContext,
    ): Response | Promise<Response> => {
      if (res instanceof Promise && peek.status(res) === "fulfilled") {
        const val = peek(res);
        return val instanceof Response && !isSse ? val : finishRespond(ctx, val);
      }
      return Promise.resolve(res).then(
        (v) => finishRespond(ctx, v),
        (e) => deps.mapError(e, ctx),
      );
    };
    if (!hasInputSchema && !isSse) {
      if (zeroArgFn !== undefined) {
        chain = composeMiddleware(mw, (ctx) => {
          try {
            const res = zeroArgFn();
            if (res instanceof Response) return res;
            return isThenableObject(res)
              ? settleThenableRespond(res, ctx)
              : finishRespond(ctx, res);
          } catch (e) {
            return deps.mapError(e, ctx);
          }
        });
      } else {
        chain = composeMiddleware(mw, (ctx) => {
          try {
            const res = handlerFn(ctx);
            if (res instanceof Response) return res;
            return isThenableObject(res)
              ? settleThenableRespond(res, ctx)
              : finishRespond(ctx, res);
          } catch (e) {
            return deps.mapError(e, ctx);
          }
        });
      }
    } else if (bodyOnlyInvoker !== undefined) {
      chain = composeMiddleware(mw, (ctx) => {
        try {
          const res = bodyOnlyInvoker(ctx as RequestContext);
          return settleThenableRespond(res, ctx);
        } catch (e) {
          return deps.mapError(e, ctx);
        }
      });
    } else if (syncInputInvoker !== undefined) {
      chain = composeMiddleware(mw, (ctx) => {
        try {
          const res = syncInputInvoker(ctx as RequestContext);
          return isThenableObject(res) ? settleThenableRespond(res, ctx) : finishRespond(ctx, res);
        } catch (e) {
          return deps.mapError(e, ctx);
        }
      });
    } else {
      const mkInp = makeHandlerInput;
      const invokeAfterAsyncValidate = (
        validated: PromiseLike<RouteInput>,
        ctx: HttpContext,
      ): Promise<unknown> =>
        Promise.resolve(validated).then((inp) => handlerFn(mkInp!(ctx as RequestContext, inp)));
      chain = composeMiddleware(mw, (ctx) => {
        try {
          let res: unknown;
          if (compiledValidator !== undefined) {
            const validated = compiledValidator(ctx);
            res = isThenableObject(validated)
              ? invokeAfterAsyncValidate(validated, ctx)
              : handlerFn(mkInp!(ctx as RequestContext, validated));
          } else {
            res = handlerFn(ctx);
          }
          return isThenableObject(res) ? settleThenableRespond(res, ctx) : finishRespond(ctx, res);
        } catch (e) {
          return deps.mapError(e, ctx);
        }
      });
    }
  }

  const liveTpl = createRouteContextTemplate(
    route.info,
    route.info.method,
    route.info.path,
    moduleRef,
    deps.serverRef,
    deps.trustedProxies,
    route.info.method === "GET",
    deps.tracker,
    deps.sessionManager,
  );
  return new RouteRuntimeRecord(
    route.info,
    timeout,
    moduleRef,
    preparedHeaders,
    status,
    defaultStatus,
    syncResponseSerializer,
    chain,
    effectiveInvoke,
    effectiveZeroArgFn,
    fast,
    !fast && usesBodyLimit(mw),
    liveTpl,
  );
}
