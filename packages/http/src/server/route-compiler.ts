// @sunxjs/transform-ignore
import { peek } from "bun";
import type { ModuleRef } from "@sunxjs/core";
import { isThenableObject } from "@sunxjs/core/internal";
import { createRouteContextTemplate, type RequestContext } from "../context/request-context.ts";
import { defaultStatusFor, HttpDefinitionError } from "../errors/index.ts";
import { composeMiddleware, usesBodyLimit, type MiddlewareHandler } from "../middleware/index.ts";
import {
  buildSerializedJsonResponse,
  serializeBody,
  prepareResponseHeaders,
} from "../routing/response.ts";
import type { DiscoveredRoute } from "../routing/types.ts";
import { SseStream } from "../sse/stream.ts";
import type { HttpContext, HttpMiddleware } from "../types.ts";
import { assertRouteSchemas } from "../validation/schema.ts";
import type { RouteInput } from "../validation/types.ts";
import type { ServerCompileDeps } from "./compiler.ts";
import { RouteRuntimeRecord, type RouteRuntime } from "./types.ts";

export interface LazyValidationHelpers {
  readonly compileHandlerInputFactory: typeof import("../context/handler-input.ts").compileHandlerInputFactory;
  readonly compileBodyOnlyRouteInvoker: typeof import("../validation/route-validator.ts").compileBodyOnlyRouteInvoker;
  readonly compileRouteValidator: typeof import("../validation/route-validator.ts").compileRouteValidator;
  readonly compileSyncInputRouteInvoker: typeof import("../validation/route-validator.ts").compileSyncInputRouteInvoker;
  readonly compileResponseProcessor: typeof import("../validation/response-serializer.ts").compileResponseProcessor;
}

export async function loadValidationHelpers(): Promise<LazyValidationHelpers> {
  const [hi, rv, rs] = await Promise.all([
    import("../context/handler-input.ts"),
    import("../validation/route-validator.ts"),
    import("../validation/response-serializer.ts"),
  ]);
  return {
    compileHandlerInputFactory: hi.compileHandlerInputFactory,
    compileBodyOnlyRouteInvoker: rv.compileBodyOnlyRouteInvoker,
    compileRouteValidator: rv.compileRouteValidator,
    compileSyncInputRouteInvoker: rv.compileSyncInputRouteInvoker,
    compileResponseProcessor: rs.compileResponseProcessor,
  };
}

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
  routeTimeout: number | undefined,
  validation?: LazyValidationHelpers,
): RouteRuntime {
  const timeout = route.sse ? 0 : (routeTimeout ?? deps.timeout);
  if (!Number.isFinite(timeout) || timeout < 0)
    throw new HttpDefinitionError("Route timeout must be a non-negative number.");
  const schemas = route.schemas;
  if (schemas !== undefined) assertRouteSchemas(schemas);
  const isSse = route.sse;
  const handlerFn = route.handler;
  const zeroArgFn = route.zeroArgHandler;
  const status = route.info.status;
  const defaultStatus = isSse ? 200 : defaultStatusFor(route.info.method);
  const preparedHeaders = prepareResponseHeaders(route.responseHeaders);
  const effectiveResponseMode = schemas?.responseMode ?? deps.responseMode;
  const compiledResponse =
    schemas?.response !== undefined && validation !== undefined
      ? validation.compileResponseProcessor(
          schemas.response,
          effectiveResponseMode,
          status,
          defaultStatus,
          isSse,
        )
      : undefined;
  const syncResponseSerializer = compiledResponse?.syncSerializer;
  const asyncResponseProcessor = compiledResponse?.processAndSerialize;
  const respUsesCtx = compiledResponse?.usesContext === true;
  const hasParamsSchema = !!schemas?.params;
  const hasQuerySchema = !!schemas?.query;
  const hasHeadersSchema = !!schemas?.headers;
  const hasBodySchema = !!schemas?.body;
  const hasInputSchema = hasParamsSchema || hasQuerySchema || hasHeadersSchema || hasBodySchema;
  const fast = mw.length === 0 && !isSse;
  const isBodyOnlySchema =
    hasBodySchema && !hasParamsSchema && !hasQuerySchema && !hasHeadersSchema;
  const makeHandlerInput =
    hasInputSchema && !isBodyOnlySchema && (!fast || zeroArgFn === undefined)
      ? validation!.compileHandlerInputFactory(
          hasParamsSchema,
          hasQuerySchema,
          hasHeadersSchema,
          hasBodySchema,
        )
      : undefined;
  const directValidationResponse =
    !isSse && deps.options.onError === undefined && deps.currentErrorFilter === undefined;
  const bodyOnlyInvoker =
    isBodyOnlySchema && schemas
      ? validation!.compileBodyOnlyRouteInvoker(schemas, handlerFn, directValidationResponse)
      : undefined;
  const syncInputInvoker =
    schemas && zeroArgFn === undefined && makeHandlerInput !== undefined
      ? validation!.compileSyncInputRouteInvoker(
          schemas,
          handlerFn,
          makeHandlerInput,
          directValidationResponse,
        )
      : undefined;
  // The specialized invokers already compile their validators, including async fallbacks.
  const compiledValidator =
    hasInputSchema && schemas && !bodyOnlyInvoker && !syncInputInvoker
      ? validation!.compileRouteValidator(schemas)
      : undefined;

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
                ? serializeBody(out, preparedHeaders, status, defaultStatus)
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

  const directZero =
    fast && !hasInputSchema && zeroArgFn !== undefined && applyFastResponseValidation === undefined;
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
  const directInvoke = fast && !hasInputSchema && wrapFastResult === undefined;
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
  let terminal: MiddlewareHandler | undefined;
  let terminalSlow: ((ctx: HttpContext, res: unknown) => Response | Promise<Response>) | undefined;
  let directTerminal = false;
  let terminalZeroArg = false;
  if (!fast) {
    const respond = (ctx: HttpContext, out: unknown): Response | Promise<Response> => {
      if (isSse) return deps.prepareSse(out, ctx as RequestContext, preparedHeaders?.raw);
      if (out instanceof Response) return out;
      if (out instanceof SseStream)
        return deps.trackSse(out, ctx as RequestContext, preparedHeaders?.raw);
      if (asyncResponseProcessor !== undefined) {
        const resolvedStatus =
          out === null || out === undefined ? (status ?? 204) : (status ?? defaultStatus);
        if (resolvedStatus !== 204 && resolvedStatus !== 304) {
          const serialized = asyncResponseProcessor(out, resolvedStatus, ctx);
          if (isThenableObject(serialized)) {
            return Promise.resolve(serialized).then((body) =>
              body === null
                ? serializeBody(out, preparedHeaders, status, defaultStatus)
                : buildSerializedJsonResponse(body, resolvedStatus, preparedHeaders),
            );
          }
          if (serialized !== null) {
            return buildSerializedJsonResponse(serialized, resolvedStatus, preparedHeaders);
          }
        }
      }
      return serializeBody(out, preparedHeaders, status, defaultStatus, syncResponseSerializer);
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
      terminalSlow = (ctx, res) =>
        isThenableObject(res) ? settleThenableRespond(res, ctx) : finishRespond(ctx, res);
      directTerminal = true;
      terminalZeroArg = zeroArgFn !== undefined;
      if (zeroArgFn !== undefined) {
        terminal = route.elideThis
          ? (ctx) => {
              try {
                const res = (route.rawHandler as () => unknown)();
                if (res instanceof Response) return res;
                return terminalSlow!(ctx, res);
              } catch (e) {
                return deps.mapError(e, ctx);
              }
            }
          : (ctx) => {
              try {
                const res = route.rawHandler.call(route.controller);
                if (res instanceof Response) return res;
                return terminalSlow!(ctx, res);
              } catch (e) {
                return deps.mapError(e, ctx);
              }
            };
      } else {
        terminal = (ctx) => {
          try {
            const res = route.rawHandler.call(route.controller, ctx);
            if (res instanceof Response) return res;
            return terminalSlow!(ctx, res);
          } catch (e) {
            return deps.mapError(e, ctx);
          }
        };
      }
    } else if (bodyOnlyInvoker !== undefined) {
      terminal = (ctx) => {
        try {
          const res = bodyOnlyInvoker(ctx as RequestContext);
          return settleThenableRespond(res, ctx);
        } catch (e) {
          return deps.mapError(e, ctx);
        }
      };
    } else if (syncInputInvoker !== undefined) {
      terminal = (ctx) => {
        try {
          const res = syncInputInvoker(ctx as RequestContext);
          return isThenableObject(res) ? settleThenableRespond(res, ctx) : finishRespond(ctx, res);
        } catch (e) {
          return deps.mapError(e, ctx);
        }
      };
    } else {
      const mkInp = makeHandlerInput;
      const invokeAfterAsyncValidate = (
        validated: PromiseLike<RouteInput>,
        ctx: HttpContext,
      ): Promise<unknown> =>
        Promise.resolve(validated).then((inp) => handlerFn(mkInp!(ctx as RequestContext, inp)));
      terminal = (ctx) => {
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
      };
    }
    chain = composeMiddleware(mw, terminal);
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
    route.rawHandler,
    route.controller,
    route.elideThis,
    directInvoke,
    directZero,
    !fast && !isSse && mw.length > 0 ? mw : undefined,
    !fast && !isSse && mw.length > 0 ? terminal : undefined,
    directTerminal,
    terminalZeroArg,
    terminalSlow,
    fast,
    !fast && usesBodyLimit(mw),
    liveTpl,
  );
}
