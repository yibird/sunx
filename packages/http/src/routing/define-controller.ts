// @sunxjs/transform-ignore
import type {
  InjectionToken,
  OptionalDependency,
  ProviderDependency,
  ResolvedDependencies,
} from "@sunxjs/core";
import {
  isArray,
  isFunc,
  isNonEmptyString,
  isPromiseLike,
  isString,
  isSymbol,
} from "@sunxjs/core/internal";
import {
  assertControllerTimeout,
  assertMwArray,
  compileFilterRules,
  EMPTY_RULES,
  markController,
  markRoute,
  setClassMetadataEntry,
  setMethodMetadataEntry,
  unshiftClassMiddleware,
  unshiftMethodMiddleware,
  type CompiledFilterRule,
} from "../decorators/metadata.ts";
import { HttpDefinitionError } from "../errors/index.ts";
import type { MiddlewareInput } from "../module.ts";
import type { HttpMethod } from "../types.ts";
import { canElideContext, ELIDE_CONTEXT_METADATA } from "./discovery.ts";
import { normalizePrefix } from "./path.ts";
import {
  assertDecoratorList,
  assertMetadataEntries,
  createRouteBuilder,
  isPlainObj,
  type CheckedRegistration,
  type ControllerClassDecorator,
  type ControllerRouteBuilder,
  type DefineControllerOptions,
  type ExplicitVerbMethod,
  type FunctionalRouteOptions,
  type MetadataEntry,
  type RecordedFunctionalRoute,
  type RouteMethodDecorator,
  type RouteVerbMethod,
  type SseRouteMethod,
} from "./route-builder.ts";

export type {
  ControllerClassDecorator,
  ControllerRouteBuilder,
  DefineControllerOptions,
  ExplicitVerbMethod,
  FunctionalRouteOptions,
  MetadataEntry,
  RouteMethodDecorator,
  RouteVerbMethod,
  SseRouteMethod,
};

export type DefinedController = new (...args: never[]) => object;

const ZERO_ARG_CLASS_METADATA = Symbol.for("sunx:zero-arg-class");
const INSTANCE_HANDLERS = Symbol("sunx.http.functionalHandlers");
const DEFINE_CONTROLLER_KEYS = new Set([
  "name",
  "path",
  "prefix",
  "inject",
  "middleware",
  "includes",
  "excludes",
  "timeout",
  "metadata",
  "decorators",
]);

const isValidToken = (v: unknown): v is InjectionToken =>
  isFunc(v) || isNonEmptyString(v) || isSymbol(v);

const isValidDependency = (v: unknown): v is ProviderDependency => {
  if (isValidToken(v)) return true;
  if (!isPlainObj(v)) return false;
  const opt = v as unknown as Partial<OptionalDependency>;
  return opt.optional === true && isValidToken(opt.token);
};

function deriveControllerName(prefix: string): string {
  const words = normalizePrefix(prefix)
    .split("/")
    .filter((seg) => seg.length > 0 && !seg.startsWith(":") && seg !== "*")
    .flatMap((seg) => seg.split(/[^A-Za-z0-9]+/))
    .filter((part) => part.length > 0)
    .map((part) => part[0]!.toUpperCase() + part.slice(1));
  if (words.length === 0) return "FunctionalController";
  const base = words.join("");
  return base.endsWith("Controller") ? base : `${base}Controller`;
}

function deriveRouteBaseName(method: HttpMethod, path: string, sse: boolean): string {
  const verbPrefix = sse ? "sse" : method.toLowerCase();
  const segments = normalizePrefix(path)
    .split("/")
    .filter((seg) => seg.length > 0);
  if (segments.length === 0) return verbPrefix;
  const parts = segments.map((seg) => {
    if (seg === "*") return "Wildcard";
    if (seg.startsWith(":")) {
      const param = seg
        .slice(1)
        .split(/[^A-Za-z0-9]+/)
        .filter((p) => p.length > 0)
        .map((p) => p[0]!.toUpperCase() + p.slice(1))
        .join("");
      return `By${param || "Param"}`;
    }
    return seg
      .split(/[^A-Za-z0-9]+/)
      .filter((p) => p.length > 0)
      .map((p) => p[0]!.toUpperCase() + p.slice(1))
      .join("");
  });
  return `${verbPrefix}${parts.join("")}`;
}

function createDryRunProxy(): unknown {
  const emptyIter = function* () {};
  const toPrim = () => "";
  const toNum = () => 0;
  const proxy: unknown = new Proxy(function () {}, {
    get(_target, prop) {
      if (prop === Symbol.toPrimitive || prop === "toString") return toPrim;
      if (prop === "valueOf") return toNum;
      if (prop === Symbol.iterator) return emptyIter;
      if (prop === "then") return undefined;
      return proxy;
    },
    apply() {
      return proxy;
    },
    construct() {
      return proxy as object;
    },
  });
  return proxy;
}

/** 拒绝在 `defineController` setup 回调中返回 Promise/Thenable（含 `async` 函数），保留同步 `void` 与链式返回。 */
type SyncSetupResult<R> = 0 extends 1 & R
  ? unknown
  : Extract<R, PromiseLike<unknown>> extends never
    ? unknown
    : never;

export function defineController<R = void>(
  setup: (r: ControllerRouteBuilder) => R & SyncSetupResult<NoInfer<R>>,
): DefinedController;
export function defineController<const Prefix extends string, R = void>(
  prefix: Prefix,
  setup: (r: ControllerRouteBuilder<Prefix>) => R & SyncSetupResult<NoInfer<R>>,
): DefinedController;
export function defineController<
  const D extends readonly ProviderDependency[] = readonly [],
  const Prefix extends string = "",
  const S extends CheckedRegistration<S, DefineControllerOptions<D, Prefix>> =
    DefineControllerOptions<D, Prefix>,
  R = void,
>(
  options: DefineControllerOptions<D, Prefix> & S,
  setup: (
    r: ControllerRouteBuilder<Prefix>,
    ...dependencies: ResolvedDependencies<D>
  ) => R & SyncSetupResult<NoInfer<R>>,
): DefinedController;
// Shared setup callbacks may intentionally know only their own relative paths.
export function defineController<R = void>(
  prefix: string,
  setup: (r: ControllerRouteBuilder) => R & SyncSetupResult<NoInfer<R>>,
): DefinedController;
export function defineController<
  const D extends readonly ProviderDependency[] = readonly [],
  const S extends CheckedRegistration<S, DefineControllerOptions<D>> = DefineControllerOptions<D>,
  R = void,
>(
  options: DefineControllerOptions<D> & S,
  setup: (
    r: ControllerRouteBuilder,
    ...dependencies: ResolvedDependencies<D>
  ) => R & SyncSetupResult<NoInfer<R>>,
): DefinedController;
export function defineController(
  first:
    | string
    | DefineControllerOptions<readonly ProviderDependency[]>
    | ((r: ControllerRouteBuilder) => unknown),
  maybeSetup?: (r: ControllerRouteBuilder, ...deps: any[]) => unknown,
): DefinedController {
  let prefix = "/";
  let explicitControllerName: string | undefined;
  let injectDeps: readonly ProviderDependency[] = [];
  let ctrlMw: readonly MiddlewareInput[] | undefined;
  let includes: readonly CompiledFilterRule[] = EMPTY_RULES;
  let excludes: readonly CompiledFilterRule[] = EMPTY_RULES;
  let ctrlTimeout: number | undefined;
  let ctrlMeta: readonly MetadataEntry[] = [];
  let ctrlDecorators: readonly ControllerClassDecorator[] = [];
  let setup: ((r: ControllerRouteBuilder, ...deps: unknown[]) => unknown) | undefined;

  if (isFunc(first)) {
    if (maybeSetup !== undefined) {
      throw new HttpDefinitionError("defineController(setup) does not accept a second argument.");
    }
    setup = first as (r: ControllerRouteBuilder, ...deps: unknown[]) => unknown;
  } else if (isString(first)) {
    prefix = first;
    setup = maybeSetup;
  } else if (isPlainObj(first)) {
    for (const key of Object.keys(first)) {
      if (!DEFINE_CONTROLLER_KEYS.has(key)) {
        throw new HttpDefinitionError(`defineController() received unknown option "${key}".`);
      }
    }
    if (first.prefix !== undefined && first.path !== undefined) {
      throw new HttpDefinitionError(
        'defineController() options cannot specify both "prefix" and "path".',
      );
    }
    const rawPrefix = first.path ?? first.prefix ?? "/";
    if (!isString(rawPrefix)) {
      throw new HttpDefinitionError("defineController() prefix/path must be a string.");
    }
    prefix = rawPrefix;

    if (first.name !== undefined) {
      if (!isString(first.name) || first.name.trim() === "") {
        throw new HttpDefinitionError("defineController() name must be a non-empty string.");
      }
      explicitControllerName = first.name.trim();
    }

    if (first.inject !== undefined) {
      if (!isArray(first.inject)) {
        throw new HttpDefinitionError("defineController() inject must be an array.");
      }
      for (let i = 0; i < first.inject.length; i++) {
        if (!Object.hasOwn(first.inject, i) || !isValidDependency(first.inject[i])) {
          throw new HttpDefinitionError(
            `defineController() inject[${i}] must be a valid InjectionToken or { token, optional: true }.`,
          );
        }
      }
      injectDeps = Object.freeze([...first.inject]);
    }

    const opts = first as DefineControllerOptions<readonly ProviderDependency[]>;
    assertMwArray(opts.middleware);
    ctrlMw = opts.middleware;
    includes = compileFilterRules(opts.includes, "includes");
    excludes = compileFilterRules(opts.excludes, "excludes");
    ctrlTimeout = assertControllerTimeout(opts.timeout);
    ctrlMeta = assertMetadataEntries(opts.metadata, "defineController()");
    ctrlDecorators = assertDecoratorList<ControllerClassDecorator>(
      opts.decorators,
      "defineController()",
    );
    setup = maybeSetup;
  } else {
    throw new HttpDefinitionError(
      "defineController() expects (setup), (prefix, setup), or (options, setup).",
    );
  }

  if (!isFunc(setup)) {
    throw new HttpDefinitionError(
      'defineController() requires a route builder callback, e.g. defineController("/items", (r) => { r.get("/", () => ...); }). For class controllers, use @Controller().',
    );
  }

  const controllerName = explicitControllerName ?? deriveControllerName(prefix);
  const staticRecords: RecordedFunctionalRoute[] = [];
  const staticBuilder = createRouteBuilder((record) => {
    staticRecords.push(record);
  });
  const placeholders = injectDeps.length === 0 ? [] : injectDeps.map(() => createDryRunProxy());
  const runSetup = (builder: ControllerRouteBuilder, deps: unknown[]) => {
    if (isPromiseLike(setup(builder, ...deps))) {
      throw new HttpDefinitionError(
        "defineController() setup callback must be synchronous; put async logic inside route handlers.",
      );
    }
  };
  runSetup(staticBuilder, placeholders);
  if (staticRecords.length === 0) {
    throw new HttpDefinitionError(`Controller "${controllerName}" declares no routes.`);
  }

  const expectedCount = staticRecords.length;

  let GeneratedController: DefinedController;
  if (injectDeps.length === 0) {
    class ZeroDepFunctionalController {}
    Object.defineProperty(ZeroDepFunctionalController, ZERO_ARG_CLASS_METADATA, {
      value: true,
      enumerable: false,
      configurable: false,
    });
    GeneratedController = ZeroDepFunctionalController;
  } else {
    class InjectedFunctionalController {
      static readonly inject = injectDeps;
      readonly [INSTANCE_HANDLERS]: ReadonlyArray<(input?: unknown) => unknown>;

      constructor(...deps: unknown[]) {
        const handlers: Array<(input?: unknown) => unknown> = [];
        const runtimeBuilder = createRouteBuilder((record) => {
          // Generated methods dispatch by index into this instance's handlers.
          const expected = staticRecords[handlers.length];
          if (
            expected &&
            (expected.method !== record.method ||
              expected.sse !== record.sse ||
              expected.explicitName !== record.explicitName ||
              normalizePrefix(expected.path) !== normalizePrefix(record.path))
          ) {
            const label = (r: RecordedFunctionalRoute) =>
              `${r.sse ? "SSE" : r.method} ${r.path}${r.explicitName ? ` (${r.explicitName})` : ""}`;
            throw new HttpDefinitionError(
              `Controller "${controllerName}" route #${handlers.length + 1}: expected ${label(expected)}, got ${label(record)}. Route declarations inside defineController() must be deterministic.`,
            );
          }
          handlers.push(record.fn);
        });
        runSetup(runtimeBuilder, deps);
        if (handlers.length !== expectedCount) {
          throw new HttpDefinitionError(
            `Controller "${controllerName}" registered ${handlers.length} route(s) at instantiation, expected ${expectedCount}. Route declarations inside defineController() must be deterministic.`,
          );
        }
        this[INSTANCE_HANDLERS] = handlers;
      }
    }
    GeneratedController = InjectedFunctionalController as unknown as DefinedController;
  }

  Object.defineProperty(GeneratedController, "name", {
    value: controllerName,
    configurable: true,
  });

  markController(GeneratedController, prefix, excludes, includes, ctrlTimeout);

  if (ctrlDecorators.length > 0) {
    const classCtx = {
      kind: "class",
      name: controllerName,
      addInitializer: () => {},
    } as unknown as ClassDecoratorContext;
    for (let i = ctrlDecorators.length - 1; i >= 0; i--) {
      ctrlDecorators[i]!(GeneratedController, classCtx);
    }
  }
  if (ctrlMeta.length > 0) {
    for (const [k, v] of ctrlMeta) setClassMetadataEntry(GeneratedController, k, v);
  }
  if (ctrlMw?.length) {
    unshiftClassMiddleware(GeneratedController, ctrlMw);
  }

  const usedExplicitNames = new Set<string>();
  const usedMethodNames = new Set<string>(["constructor"]);

  for (let i = 0; i < staticRecords.length; i++) {
    const rec = staticRecords[i]!;
    let handlerName: string;
    if (rec.explicitName !== undefined) {
      if (usedExplicitNames.has(rec.explicitName)) {
        throw new HttpDefinitionError(
          `Duplicate route handler name "${rec.explicitName}" in controller "${controllerName}".`,
        );
      }
      usedExplicitNames.add(rec.explicitName);
      if (usedMethodNames.has(rec.explicitName)) {
        let suffix = 2;
        while (usedMethodNames.has(`${rec.explicitName}_${suffix}`)) suffix++;
        const propKey = `${rec.explicitName}_${suffix}`;
        usedMethodNames.add(propKey);
        attachFunctionalMethod(
          GeneratedController,
          propKey,
          rec.explicitName,
          rec,
          i,
          injectDeps.length > 0,
        );
        continue;
      }
      handlerName = rec.explicitName;
    } else {
      const fnName =
        rec.fn.name && rec.fn.name !== "anonymous" && rec.fn.name !== "constructor"
          ? rec.fn.name
          : deriveRouteBaseName(rec.method, rec.path, rec.sse);
      let candidate = fnName;
      let suffix = 2;
      while (usedMethodNames.has(candidate)) {
        candidate = `${fnName}_${suffix}`;
        suffix++;
      }
      handlerName = candidate;
    }

    usedMethodNames.add(handlerName);
    attachFunctionalMethod(
      GeneratedController,
      handlerName,
      handlerName,
      rec,
      i,
      injectDeps.length > 0,
    );
  }

  return GeneratedController;
}

function attachFunctionalMethod(
  ctor: DefinedController,
  propKey: string,
  handlerName: string,
  rec: RecordedFunctionalRoute,
  index: number,
  hasInjectedDeps: boolean,
): void {
  const zeroArg = canElideContext(rec.fn);
  let methodFn: Function;

  if (!hasInjectedDeps) {
    const direct = rec.fn;
    methodFn = zeroArg
      ? function () {
          return direct();
        }
      : function (input: unknown) {
          return direct(input);
        };
  } else {
    methodFn = zeroArg
      ? function (this: { readonly [INSTANCE_HANDLERS]: ReadonlyArray<() => unknown> }) {
          return this[INSTANCE_HANDLERS][index]!();
        }
      : function (
          this: { readonly [INSTANCE_HANDLERS]: ReadonlyArray<(inp: unknown) => unknown> },
          input: unknown,
        ) {
          return this[INSTANCE_HANDLERS][index]!(input);
        };
  }

  Object.defineProperty(methodFn, "name", { value: handlerName, configurable: true });
  if (zeroArg) {
    Object.defineProperty(methodFn, ELIDE_CONTEXT_METADATA, {
      value: true,
      enumerable: false,
      configurable: false,
    });
  }

  Object.defineProperty(ctor.prototype, propKey, {
    value: methodFn,
    writable: true,
    enumerable: false,
    configurable: true,
  });

  if (rec.decorators.length > 0) {
    const methodCtx = {
      kind: "method",
      name: handlerName,
      static: false,
      private: false,
      access: {
        has: (obj: object) => propKey in obj,
        get: (obj: Record<string, unknown>) => obj[propKey],
      },
      addInitializer: () => {},
    } as unknown as ClassMethodDecoratorContext;
    for (let d = rec.decorators.length - 1; d >= 0; d--) {
      rec.decorators[d]!(methodFn as (...args: any[]) => unknown, methodCtx);
    }
  }

  if (rec.metadata.length > 0) {
    for (const [k, v] of rec.metadata) setMethodMetadataEntry(methodFn, k, v);
  }

  if (rec.middleware.length > 0) {
    unshiftMethodMiddleware(methodFn, rec.middleware);
  }

  markRoute(methodFn, {
    method: rec.method,
    path: rec.path,
    schemas: rec.schemas,
    sse: rec.sse,
    handlerName,
  });
}
