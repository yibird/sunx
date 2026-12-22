// @sunxjs/transform-ignore
import {
  createToken,
  defineModule,
  LOGGER,
  MODULES,
  packageLogger,
  readModuleDefinition,
} from "@sunxjs/core";
import type { AsyncModuleConfig, DynamicModule, InjectionToken, Logger } from "@sunxjs/core";
import type { ModuleInput, ModuleRegistry, ProviderDependency, ProviderLike } from "@sunxjs/core";
import type { ResolvedDependencies } from "@sunxjs/core";
import { getControllerMetadata } from "./decorators/metadata.ts";
import { HttpDefinitionError, type ErrorFilterClass } from "./errors.ts";
import { HttpServer, type HttpServerSettings } from "./server/index.ts";
import type { SessionOptions } from "./session/index.ts";
import type { HttpMiddleware, HttpMiddlewareFn } from "./types.ts";
import type { ResponseSchemaMode } from "./validation/index.ts";

export function assertOptionKeys<T extends object>(
  name: string,
  options: T,
  allowed: readonly (keyof NoInfer<T> & string)[],
): void {
  if (!options || typeof options !== "object" || Array.isArray(options)) {
    throw new HttpDefinitionError(`${name} options must be an object.`);
  }
  for (const key of Object.keys(options)) {
    if (!(allowed as readonly string[]).includes(key)) {
      throw new HttpDefinitionError(
        `${name}: unknown option "${key}". Expected one of: ${allowed.join(", ")}.`,
      );
    }
  }
}

export interface MiddlewareEntry {
  readonly middleware: InjectionToken<HttpMiddleware>;
  readonly module?: ModuleInput;
}
export interface ControllerEntry {
  readonly controller: InjectionToken<object>;
  readonly module?: ModuleInput;
  readonly middleware?: readonly MiddlewareInput[];
}
export interface GatewayEntry {
  readonly gateway: InjectionToken<object>;
  readonly module?: ModuleInput;
}
export type ControllerInput = InjectionToken<object> | ControllerEntry;
export type GatewayInput = InjectionToken<object> | GatewayEntry;
export type MiddlewareInput =
  InjectionToken<HttpMiddleware> | MiddlewareEntry | HttpMiddleware | HttpMiddlewareFn;
export interface HttpShutdownOptions {
  readonly drainDelay?: number;
  readonly timeout?: number;
  readonly allowDuringDrain?: (request: Request) => boolean;
}
export interface HttpModuleOptions {
  readonly imports?: readonly ModuleInput[];
  readonly prefix?: string;
  readonly controllers?: readonly ControllerInput[];
  readonly gateways?: readonly GatewayInput[];
  readonly middleware?: readonly MiddlewareInput[];
  readonly modules?: readonly ModuleInput[];
  readonly server?: HttpServerSettings;
  /** 内置服务端 Session 配置（不传或 `true` 默认启用惰性 `MemorySessionStore`；传 `false` 禁用）。 */
  readonly session?: boolean | SessionOptions<object>;
  readonly shutdown?: HttpShutdownOptions;
  readonly onError?: ErrorFilterClass;
  readonly timeout?: number;
  /** 全局默认响应 Schema 运行期策略（`"strip"` | `"validate"` | `"none"`，默认 `"strip"`）。 */
  readonly responseMode?: ResponseSchemaMode;
  /** 启动监听时是否打印所有已注册路由（含 SSE 与 WebSocket 端点），默认 `true`。 */
  readonly logRoutes?: boolean;
}
export type HttpModuleAsyncOptions<D extends readonly ProviderDependency[] = readonly []> =
  AsyncModuleConfig<Omit<HttpModuleOptions, "imports"> | undefined | void, D>;

export const HTTP_OPTIONS = createToken<HttpModuleOptions>("sunx:http:options");

function controllerFromProvider(p: ProviderLike): InjectionToken<object> | undefined {
  let token: unknown, value: unknown;
  if (typeof p === "function") token = value = p;
  else if (p && typeof p === "object") {
    token = p.provide;
    if ("useClass" in p) value = p.useClass;
    else if ("useValue" in p) value = p.useValue;
    else return undefined;
  } else return undefined;
  if (typeof token !== "function" && typeof token !== "string" && typeof token !== "symbol")
    return undefined;
  const ctor =
    typeof value === "function"
      ? value
      : value && typeof value === "object"
        ? (value as object).constructor
        : undefined;
  return typeof ctor === "function" && getControllerMetadata(ctor)
    ? (token as InjectionToken<object>)
    : undefined;
}

export function controllersFromModules(
  modules: readonly ModuleInput[],
): readonly ControllerEntry[] {
  const entries: ControllerEntry[] = [];
  const visited = new Set<ModuleInput>();
  for (const def of modules) {
    if (!def || (typeof def !== "object" && typeof def !== "function") || visited.has(def))
      continue;
    visited.add(def);
    const modDef = readModuleDefinition(def);
    const base = (modDef as Partial<DynamicModule>).module;
    const providers = [
      ...(base ? (readModuleDefinition(base).providers ?? []) : []),
      ...(modDef.providers ?? []),
    ];
    const seen = new Set<InjectionToken>();
    for (const p of providers) {
      const ctrl = controllerFromProvider(p);
      if (ctrl && !seen.has(ctrl)) {
        seen.add(ctrl);
        entries.push({ controller: ctrl, module: def });
      }
    }
  }
  return Object.freeze(entries);
}

const HTTP_BASE = defineModule({ name: "HttpModule" });

function buildModule(
  imports: readonly ModuleInput[] | undefined,
  optionsProvider: ProviderLike,
): DynamicModule {
  const mod: DynamicModule = {
    module: HTTP_BASE,
    rootToken: HttpServer,
    imports: [...(imports ?? [])],
    providers: [
      optionsProvider,
      {
        provide: HttpServer,
        inject: [HTTP_OPTIONS, MODULES, LOGGER],
        useFactory: (cfg: HttpModuleOptions, modules: ModuleRegistry, logger: Logger) =>
          new HttpServer(cfg, modules, packageLogger(logger, "http"), mod),
      },
    ],
    exports: [HttpServer],
  };
  return mod;
}

export class HttpModule {
  static forRoot(options: HttpModuleOptions = {}): DynamicModule {
    if (!options || typeof options !== "object" || Array.isArray(options)) {
      throw new HttpDefinitionError("HttpModule.forRoot() options must be an object.");
    }
    return buildModule(options.imports, { provide: HTTP_OPTIONS, useValue: options });
  }

  static forRootAsync<const D extends readonly ProviderDependency[] = readonly []>(
    options: HttpModuleAsyncOptions<D>,
  ): DynamicModule {
    if (!options || typeof options !== "object" || Array.isArray(options)) {
      throw new HttpDefinitionError("HttpModule.forRootAsync() options must be an object.");
    }
    if (typeof options.useFactory !== "function") {
      throw new HttpDefinitionError("HttpModule.forRootAsync() requires a useFactory function.");
    }
    if (options.imports !== undefined && !Array.isArray(options.imports)) {
      throw new HttpDefinitionError("HttpModule.forRootAsync() imports must be an array.");
    }
    if (options.inject !== undefined && !Array.isArray(options.inject)) {
      throw new HttpDefinitionError("HttpModule.forRootAsync() inject must be an array.");
    }
    return buildModule(options.imports, {
      provide: HTTP_OPTIONS,
      inject: (options.inject ?? []) as readonly ProviderDependency[],
      useFactory: async (...deps: unknown[]) => {
        const res = await options.useFactory(...(deps as ResolvedDependencies<D>));
        if (res === undefined) return {};
        if (!res || typeof res !== "object" || Array.isArray(res)) {
          throw new HttpDefinitionError(
            "HttpModule.forRootAsync() factory must return an options object or undefined.",
          );
        }
        return res;
      },
    });
  }
}
