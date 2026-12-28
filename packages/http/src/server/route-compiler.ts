// @sunxjs/transform-ignore
import { peek } from "bun";
import type { ModuleRef } from "@sunxjs/core";
import { isPromise, isThenableObject } from "@sunxjs/core/internal";
import { createRouteContextTemplate, type RequestContext } from "../context/request-context.ts";
import { defaultStatusFor } from "../errors/index.ts";
import { composeMiddleware, usesBodyLimit, type MiddlewareHandler } from "../middleware/index.ts";
import {
  buildSerializedJsonResponse,
  isBodylessStatus,
  normalizeResult,
  prepareResponseHeaders,
  serializeBody,
} from "../routing/response.ts";
import type { DiscoveredRoute } from "../routing/types.ts";
import { isTrackedStream, prepareSseResult } from "../sse/runtime.ts";
import { HttpDefinitionError } from "../errors/index.ts";
import type { HttpContext, RegisteredMiddleware as HttpMiddleware } from "../types.ts";
import { isSchemaAdapter, isStandardSchema } from "../validation/schema.ts";
import type { RouteInput } from "../validation/types.ts";
import type { ServerCompileDeps } from "./compiler.ts";
import { RouteRuntimeRecord, type RouteRuntime, type StaticRouteEntry } from "./types.ts";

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
  const schemas = route.schemas;
  const isSse = route.sse;
  const handlerFn = route.handler;
  const zeroArgFn = route.zeroArgHandler;
  const status = route.info.status;
  const defaultStatus = isSse ? 200 : defaultStatusFor(route.info.method);
  const preparedHeaders = prepareResponseHeaders(route.responseHeaders);
  const effectiveResponseMode = schemas?.responseMode ?? deps.responseMode;
  // Only ordinary results use a route-selected schema. Raw responses and implicit 204s bypass it.
  let response = schemas?.response;
  if (
    response !== undefined &&
    !isSse &&
    effectiveResponseMode !== "none" &&
    !isStandardSchema(response) &&
    !isSchemaAdapter(response)
  ) {
    const code = status ?? defaultStatus;
    response = Object.prototype.propertyIsEnumerable.call(response, code)
      ? response[code]
      : undefined;
  }
  const compiledResponse =
    response !== undefined && validation !== undefined
      ? validation.compileResponseProcessor(
          response,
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
      ? validation!.compileBodyOnlyRouteInvoker(schemas, handlerFn, directValidationResponse, {
          maxSize: deps.pools.maxPerRoute,
          registry: deps.pools,
        })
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

  // An unmatched status leaves ordinary serialization to the caller. SSE ownership stays tier-specific.
  const renderValidated =
    asyncResponseProcessor &&
    ((out: unknown, ctx: HttpContext) => {
      const code = status ?? (out === null || out === undefined ? 204 : defaultStatus);
      if (isBodylessStatus(code)) return undefined;
      const serialized = asyncResponseProcessor(out, code, ctx);
      if (isThenableObject(serialized)) {
        return Promise.resolve(serialized).then((body) =>
          body === null
            ? serializeBody(out, preparedHeaders, status, defaultStatus)
            : buildSerializedJsonResponse(body, code, preparedHeaders),
        );
      }
      return serialized === null
        ? undefined
        : buildSerializedJsonResponse(serialized, code, preparedHeaders);
    });
  const applyFastResponseValidation =
    fast && renderValidated
      ? (out: unknown, ctx: HttpContext) =>
          out instanceof Response || isTrackedStream(out) ? out : (renderValidated(out, ctx) ?? out)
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
  if (effectiveZeroArgFn !== undefined && wrapFastResult !== undefined) {
    const baseZero = effectiveZeroArgFn;
    effectiveZeroArgFn = respUsesCtx
      ? undefined
      : () => wrapFastResult(baseZero(), undefined as never);
  }

  let effectiveInvoke: (input: HttpContext) => unknown = handlerFn;
  const directInvoke = fast && !hasInputSchema && wrapFastResult === undefined;
  if (fast) {
    const invokeInput = bodyOnlyInvoker ?? syncInputInvoker;
    if (invokeInput !== undefined) {
      effectiveInvoke = (ctx) => invokeInput(ctx as RequestContext);
    } else if (compiledValidator !== undefined) {
      if (zeroArgFn !== undefined) {
        const settleZero = (validated: PromiseLike<RouteInput>): Promise<unknown> =>
          Promise.resolve(validated).then(() => zeroArgFn());
        effectiveInvoke = (ctx) => {
          const validated = compiledValidator(ctx);
          return isThenableObject(validated) ? settleZero(validated) : zeroArgFn();
        };
      } else {
        const mkInp = makeHandlerInput!;
        const settleInput = (
          validated: PromiseLike<RouteInput>,
          ctx: RequestContext,
        ): Promise<unknown> => Promise.resolve(validated).then((inp) => handlerFn(mkInp(ctx, inp)));
        effectiveInvoke = (ctx) => {
          const validated = compiledValidator(ctx);
          return isThenableObject(validated)
            ? settleInput(validated, ctx as RequestContext)
            : handlerFn(mkInp(ctx as RequestContext, validated));
        };
      }
    }
    if (wrapFastResult !== undefined) {
      const invoke = effectiveInvoke;
      effectiveInvoke = (ctx) => wrapFastResult(invoke(ctx), ctx);
    }
  }

  let chain: MiddlewareHandler | undefined;
  let terminal: MiddlewareHandler | undefined;
  let terminalSlow: ((ctx: HttpContext, res: unknown) => Response | Promise<Response>) | undefined;
  let directTerminal = false;
  let terminalZeroArg = false;
  if (!fast) {
    const respond = (ctx: HttpContext, out: unknown): Response | Promise<Response> => {
      if (isSse) out = prepareSseResult(out);
      if (out instanceof Response) return out;
      if (isTrackedStream(out))
        return deps.trackStream(out, ctx as RequestContext, preparedHeaders?.raw);
      return (
        renderValidated?.(out, ctx) ??
        serializeBody(out, preparedHeaders, status, defaultStatus, syncResponseSerializer)
      );
    };
    const catchRespond = (out: Promise<Response>, ctx: HttpContext): Promise<Response> =>
      out.catch((e) => deps.mapError(e, ctx));
    const finishRespond = (ctx: HttpContext, val: unknown): Response | Promise<Response> => {
      try {
        const out = respond(ctx, val);
        return isPromise(out) ? catchRespond(out, ctx) : out;
      } catch (e) {
        return deps.mapError(e, ctx);
      }
    };
    const settleThenableRespond = (
      res: PromiseLike<unknown>,
      ctx: HttpContext,
    ): Response | Promise<Response> => {
      if (isPromise(res) && peek.status(res) === "fulfilled") {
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
          return isThenableObject(res) ? settleThenableRespond(res, ctx) : finishRespond(ctx, res);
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
    chain = composeMiddleware(mw, terminal, {
      maxSize: deps.pools.maxPerRoute,
      registry: deps.pools,
    });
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
    !fast && !isSse ? mw : undefined,
    !fast && !isSse ? terminal : undefined,
    directTerminal,
    terminalZeroArg,
    terminalSlow,
    fast,
    !fast && usesBodyLimit(mw),
    liveTpl,
  );
}

/**
 * Evaluates a `static: true` constant GET/HEAD route once during boot and snapshots its bytes,
 * status, and headers for Bun native static `Response` registration and `app.inject()` parity.
 */
export async function compileStaticRouteEntry(
  route: DiscoveredRoute,
  runtime: RouteRuntime,
): Promise<StaticRouteEntry> {
  const { method, path, controller, handler } = route.info;
  if (method !== "GET" && method !== "HEAD") {
    throw new HttpDefinitionError(
      `Route "${method} ${path}" (${controller}.${handler}) cannot use static: true; only GET and HEAD are supported.`,
    );
  }
  let raw: unknown;
  try {
    raw = route.elideThis ? route.rawHandler() : route.rawHandler.call(route.controller);
  } catch (cause) {
    throw new HttpDefinitionError(
      `Static route "${method} ${path}" (${controller}.${handler}) threw during pre-rendering.`,
      { cause },
    );
  }
  if (isThenableObject(raw) || isTrackedStream(raw)) {
    throw new HttpDefinitionError(
      `Static route "${method} ${path}" (${controller}.${handler}) must return a synchronous constant value, not a Promise or stream.`,
    );
  }
  const res = normalizeResult(
    raw as never,
    runtime.preparedHeaders,
    runtime.status,
    runtime.defaultStatus,
    runtime.syncResponseSerializer,
  );
  const body =
    method === "HEAD" || res.body === null
      ? new Uint8Array(0)
      : new Uint8Array(await res.arrayBuffer());
  const headers: [string, string][] = [];
  res.headers.forEach((value, key) => {
    headers.push([key, value]);
  });
  return {
    body,
    status: res.status,
    headers,
  };
}
