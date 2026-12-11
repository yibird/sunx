import type {
  AsyncModuleConfig,
  InjectionToken,
  ModuleInput,
  ProviderDependency,
} from "@sunx/core";
import { HttpDefinitionError } from "../error/errors.ts";
import type { ErrorFilterClass } from "../error/filter.ts";
import type { HttpMiddleware, HttpMiddlewareFn } from "../types.ts";
import type { HttpServerSettings } from "../server/settings.ts";

export function assertOptionKeys<T extends object>(
  name: string,
  options: T,
  allowed: readonly (keyof NoInfer<T> & string)[],
): void {
  if (!options || typeof options !== "object" || Array.isArray(options))
    throw new HttpDefinitionError(`${name} options must be an object.`);
  for (const key of Object.keys(options)) {
    if (!(allowed as readonly string[]).includes(key))
      throw new HttpDefinitionError(
        `${name}: unknown option "${key}". Expected one of: ${allowed.join(", ")}.`,
      );
  }
}

/** 中间件注册条目。 */
export interface MiddlewareEntry {
  readonly middleware: InjectionToken<HttpMiddleware>;
  /**
   * 声明模块。省略时从唯一的 class Provider 声明推断；
   * 工厂、useValue、alias，或多个模块都有 class 声明时必须显式提供。
   */
  readonly module?: ModuleInput;
}

/** Controller 注册条目，可附加局部中间件列表。 */
export interface ControllerEntry {
  readonly controller: InjectionToken<object>;
  /**
   * 声明模块。省略时从唯一的 class Provider 声明推断；
   * 工厂、useValue、alias，或多个模块都有 class 声明时必须显式提供。
   */
  readonly module?: ModuleInput;
  /** 仅作用于当前 Controller 的中间件，在全局中间件之后按顺序执行。 */
  readonly middleware?: readonly MiddlewareInput[];
}

/** WebSocket Gateway 注册条目。 */
export interface GatewayEntry {
  readonly gateway: InjectionToken<object>;
  /**
   * 声明模块。省略时从唯一的 class Provider 声明推断；
   * 工厂、useValue、alias，或多个模块都有 class 声明时必须显式提供。
   */
  readonly module?: ModuleInput;
}

/** 允许直接传 token 或完整条目。 */
export type ControllerInput = InjectionToken<object> | ControllerEntry;
/** 允许直接传 token 或完整 Gateway 条目。 */
export type GatewayInput = InjectionToken<object> | GatewayEntry;
/** 允许直接传 DI token、完整条目、中间件实例对象或中间件函数。 */
export type MiddlewareInput =
  | InjectionToken<HttpMiddleware>
  | MiddlewareEntry
  | HttpMiddleware
  | HttpMiddlewareFn;

/** 优雅关闭排空与超时配置。 */
export interface HttpShutdownOptions {
  /** 停止监听前保持 503 的时长（毫秒），用于 readiness/LB 观测。默认 0。 */
  readonly drainDelay?: number;
  /** 等待在途请求/连接的上限（毫秒）；Core closeTimeout 是外层总时限。默认 10000。 */
  readonly timeout?: number;
  /**
   * 排空阶段豁免判断函数：返回 `true` 时在 `draining` 状态下仍放行该请求（例如 K8s liveness 探针）；
   * 内置 `healthCheck()` 中间件的 liveness 路径默认自动豁免。
   */
  readonly allowDuringDrain?: (request: Request) => boolean;
}

/** `HttpModule.forRoot()` 与 `forRootAsync()` 工厂的配置项。 */
export interface HttpModuleOptions {
  /** 仅用于只服务 HTTP、应用其他地方未导入的模块。 */
  readonly imports?: readonly ModuleInput[];
  /** 全局路由前缀（如 `"/api/v1"`），自动归一化并拼接到所有已发现的 HTTP 路由之前。 */
  readonly prefix?: string;
  /** 显式 Controller 条目；声明后进入精确模式，不再自动发现。 */
  readonly controllers?: readonly ControllerInput[];
  /** 显式 Gateway 条目；声明后进入精确模式，不再自动发现。 */
  readonly gateways?: readonly GatewayInput[];
  /** 全局中间件，对所有 HTTP 路由按声明顺序执行。 */
  readonly middleware?: readonly MiddlewareInput[];
  /**
   * 把自动发现限制在列出的模块。省略且未显式声明 controllers/gateways 时，
   * 扫描应用图中的全部 class Provider；模块必须已进入应用图（根模块导入或 `imports`）。
   */
  readonly modules?: readonly ModuleInput[];
  /** 底层 Bun HTTP 服务器监听选项（端口、主机名、TLS 等）。 */
  readonly server?: HttpServerSettings;
  /** 优雅关闭排空与超时策略。 */
  readonly shutdown?: HttpShutdownOptions;
  /**
   * 自定义错误处理：继承 `ErrorFilter` 并注册为 class Provider 的类。
   * HttpServer 在启动期从容器解析它，因此可以注入 Logger、Config 等依赖。
   */
  readonly onError?: ErrorFilterClass;
  /** 全局接口超时（毫秒），默认 30000；0 关闭。SSE/WebSocket 不受影响。 */
  readonly timeout?: number;
}

/** 异步 HTTP 配置；`imports` 同时参与工厂依赖和 Controller/Gateway 模块图。 */
export type HttpModuleAsyncOptions<D extends readonly ProviderDependency[] = readonly []> =
  AsyncModuleConfig<Omit<HttpModuleOptions, "imports"> | undefined | void, D>;
