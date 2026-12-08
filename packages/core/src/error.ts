/**
 * 稳定错误码。已发布后不重命名、不复用。
 */
export const ERROR_CODES = Object.freeze({
  ProviderNotFound: "SWC2001",
  ProviderRegistration: "SWC2002",
  ModuleDefinition: "SWC2003",
  ModuleCircularDependency: "SWC2004",
  CircularDependency: "SWC2005",
  DependencyMetadata: "SWC2006",
  ProviderNotExported: "SWC2007",
  ApplicationState: "SWC2008",
  Lifecycle: "SWC2009",
  ApplicationStartup: "SWC2010",
  ProviderCreation: "SWC2011",
  ScopeViolation: "SWC2012",
  ShutdownTimeout: "SWC2014",
  ProviderNotReady: "SWC2015",
  InjectionContext: "SWC2016",
  Config: "SWC2017",
} as const);

export type AppErrorCode = (typeof ERROR_CODES)[keyof typeof ERROR_CODES];

/** 框架错误的公共基类。调用方可用 `code` 区分错误，不必解析面向开发者的诊断消息。 */
export class AppError extends Error {
  constructor(
    readonly code: AppErrorCode,
    message: string,
    options?: ErrorOptions,
  ) {
    super(message, options);
    this.name = new.target.name;
  }
}

/** 找不到当前模块可见的 Provider 时抛出（错误码 `SWC2001`）。 */
export class ProviderNotFoundError extends AppError {
  constructor(tokenName: string, moduleName: string, path: readonly string[] = []) {
    super(
      ERROR_CODES.ProviderNotFound,
      `Cannot resolve provider "${tokenName}" in module "${moduleName}".${path.length ? `\nResolution path:\n  ${path.join("\n  -> ")}` : ""}`,
    );
  }
}

/** 创建实例失败。`providerPath` 从本次请求的 Provider 指向失败节点，`cause` 保留原始抛出值。 */
export class ProviderCreationError extends AppError {
  constructor(
    readonly providerPath: readonly string[],
    cause: unknown,
  ) {
    super(
      ERROR_CODES.ProviderCreation,
      `Failed to create provider:\n  ${providerPath.join("\n  -> ")}: ${cause instanceof Error ? cause.message : String(cause)}`,
      { cause },
    );
  }
}

/** Provider 定义结构非法、重复注册或覆盖 Token 不存在时抛出（错误码 `SWC2002`）。 */
export class ProviderRegistrationError extends AppError {
  constructor(message: string, options?: ErrorOptions) {
    super(ERROR_CODES.ProviderRegistration, message, options);
  }
}

/** 模块定义结构、导出边界或导入歧义非法时抛出（错误码 `SWC2003`）。 */
export class ModuleDefinitionError extends AppError {
  constructor(message: string) {
    super(ERROR_CODES.ModuleDefinition, message);
  }
}

/** 模块之间出现循环 `imports` 时抛出，消息包含完整循环路径（错误码 `SWC2004`）。 */
export class ModuleCircularDependencyError extends AppError {
  constructor(path: readonly string[]) {
    super(
      ERROR_CODES.ModuleCircularDependency,
      `Module import cycle detected:\n  ${path.join("\n  -> ")}`,
    );
  }
}

/** Provider 之间出现循环依赖（含 `inject()` 同步循环）时抛出（错误码 `SWC2005`）。 */
export class CircularDependencyError extends AppError {
  constructor(path: readonly string[]) {
    super(
      ERROR_CODES.CircularDependency,
      `Circular dependency detected:\n  ${path.join("\n  -> ")}`,
    );
  }
}

/** 类构造函数依赖元数据缺失、版本不兼容或参数无法映射为运行时 Token 时抛出（错误码 `SWC2006`）。 */
export class DependencyMetadataError extends AppError {
  constructor(message: string, options?: ErrorOptions) {
    super(ERROR_CODES.DependencyMetadata, message, options);
  }
}

/** 目标 Token 存在于被导入模块中但未加入其 `exports` 列表时抛出（错误码 `SWC2007`）。 */
export class ProviderNotExportedError extends AppError {
  constructor(tokenName: string, moduleName: string, path: readonly string[] = [], owner?: string) {
    super(
      ERROR_CODES.ProviderNotExported,
      `Provider "${tokenName}" exists in imported module "${owner ?? moduleName}" but is not exported from it.${path.length ? `\nResolution path:\n  ${path.join("\n  -> ")}` : ""}`,
    );
  }
}

/** 在不允许的应用状态下调用初始化、启动、停止、关闭或解析 API 时抛出（错误码 `SWC2008`）。 */
export class ApplicationStateError extends AppError {
  constructor(message: string) {
    super(ERROR_CODES.ApplicationState, message);
  }
}

/** 生命周期钩子失败；`cause` 保留钩子原始错误，`provider` 指出失败实例。 */
export class LifecycleError extends AppError {
  constructor(
    readonly hook: string,
    readonly provider: string | undefined,
    cause: unknown,
  ) {
    super(
      ERROR_CODES.Lifecycle,
      `Lifecycle hook "${hook}" failed${provider ? ` for "${provider}"` : ""}: ${cause instanceof Error ? cause.message : String(cause)}`,
      { cause },
    );
  }
}

/** 作用域使用错误：缺少 ScopeContext、作用域已释放，或 Singleton 直接/间接依赖 Scoped。 */
export class ScopeViolationError extends AppError {
  constructor(message: string, path: readonly string[] = []) {
    super(
      ERROR_CODES.ScopeViolation,
      `${message}${path.length ? `\nScope path:\n  ${path.join("\n  -> ")}` : ""}`,
    );
  }
}

/** 关闭超过配置时限；未完成的阶段不会被报告为已释放。 */
export class ShutdownTimeoutError extends AppError {
  constructor(
    readonly phase: string,
    readonly timeout: number,
  ) {
    super(
      ERROR_CODES.ShutdownTimeout,
      `Application close timed out after ${timeout}ms while ${phase}. Some resources may still be running and were not reported as released.`,
    );
  }
}

/** 同步 `get()` 遇到异步创建、未落定的 lazy 或 Transient 时使用；异步场景应改用 `resolve()`。 */
export class ProviderNotReadyError extends AppError {
  constructor(
    readonly provider: string,
    reason: string,
  ) {
    super(
      ERROR_CODES.ProviderNotReady,
      `Provider "${provider}" is not available synchronously: ${reason}. Use await resolve() for asynchronous creation.`,
    );
  }
}

/** 在容器构造类实例之外调用 `inject()` 时抛出（错误码 `SWC2016`）。 */
export class InjectionContextError extends AppError {
  constructor(tokenName: string) {
    super(
      ERROR_CODES.InjectionContext,
      `inject(${tokenName}) was called outside construction. inject() only works in a field initializer or constructor of a class the container builds.`,
    );
  }
}

/** 配置文件加载、解析、合并校验或 `getOrThrow()` 缺失键时抛出（错误码 `SWC2017`）。 */
export class ConfigError extends AppError {
  constructor(message: string, options?: ErrorOptions) {
    super(ERROR_CODES.Config, message, options);
  }
}
