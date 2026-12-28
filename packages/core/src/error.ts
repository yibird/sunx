// @sunxjs/transform-ignore
import { errorMessage } from "./internal/error.ts";

/** 框架错误的公共基类。调用方应通过异常类（`instanceof`）区分错误，不必解析面向开发者的诊断消息。 */
export class AppError extends Error {
  constructor(message: string, options?: ErrorOptions) {
    super(message, options);
    this.name = new.target.name;
  }
}

/** 找不到当前模块可见的 Provider 时抛出。 */
export class ProviderNotFoundError extends AppError {
  constructor(tokenName: string, moduleName: string, path: readonly string[] = [], hint?: string) {
    super(
      `Cannot resolve provider "${tokenName}" in module "${moduleName}".${path.length ? `\nResolution path:\n  ${path.join("\n  -> ")}` : ""}${hint ? `\nHint: ${hint}` : ""}`,
    );
  }
}

/** 创建实例失败。`providerPath` 从本次请求的 Provider 指向失败节点，`cause` 保留原始抛出值。 */
export class ProviderCreationError extends AppError {
  constructor(
    readonly providerPath: readonly string[],
    cause: unknown,
  ) {
    super(`Failed to create provider:\n  ${providerPath.join("\n  -> ")}: ${errorMessage(cause)}`, {
      cause,
    });
  }
}

/** Provider 定义结构非法、重复注册或覆盖 Token 不存在时抛出。 */
export class ProviderRegistrationError extends AppError {
  constructor(message: string, options?: ErrorOptions) {
    super(message, options);
  }
}

/** 模块定义结构、导出边界或导入歧义非法时抛出。 */
export class ModuleDefinitionError extends AppError {
  constructor(message: string) {
    super(message);
  }
}

/** 模块之间出现循环 `imports` 时抛出，消息包含完整循环路径。 */
export class ModuleCircularDependencyError extends AppError {
  constructor(path: readonly string[]) {
    super(`Module import cycle detected:\n  ${path.join("\n  -> ")}`);
  }
}

/** Provider 之间出现循环依赖（含 `inject()` 同步循环）时抛出。 */
export class CircularDependencyError extends AppError {
  constructor(path: readonly string[]) {
    super(`Circular dependency detected:\n  ${path.join("\n  -> ")}`);
  }
}

/** 类构造函数依赖元数据缺失、版本不兼容或参数无法映射为运行时 Token 时抛出。 */
export class DependencyMetadataError extends AppError {
  constructor(message: string, options?: ErrorOptions) {
    super(message, options);
  }
}

/** 目标 Token 存在于被导入模块中但未加入其 `exports` 列表时抛出。 */
export class ProviderNotExportedError extends AppError {
  constructor(tokenName: string, moduleName: string, path: readonly string[] = [], owner?: string) {
    super(
      `Provider "${tokenName}" exists in imported module "${owner ?? moduleName}" but is not exported from it.${path.length ? `\nResolution path:\n  ${path.join("\n  -> ")}` : ""}`,
    );
  }
}

/** 在不允许的应用状态下调用初始化、启动、停止、关闭或解析 API 时抛出。 */
export class ApplicationStateError extends AppError {
  constructor(message: string) {
    super(message);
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
      `Lifecycle hook "${hook}" failed${provider ? ` for "${provider}"` : ""}: ${errorMessage(cause)}`,
      { cause },
    );
  }
}

/** 作用域使用错误：缺少 ScopeContext、作用域已释放，或 Singleton 直接/间接依赖 Scoped。 */
export class ScopeViolationError extends AppError {
  constructor(message: string, path: readonly string[] = []) {
    super(`${message}${path.length ? `\nScope path:\n  ${path.join("\n  -> ")}` : ""}`);
  }
}

/** 关闭超过配置时限；未完成的阶段不会被报告为已释放。 */
export class ShutdownTimeoutError extends AppError {
  constructor(
    readonly phase: string,
    readonly timeout: number,
  ) {
    super(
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
      `Provider "${provider}" is not available synchronously: ${reason}. Use await resolve() for asynchronous creation.`,
    );
  }
}

/** 在容器构造类实例之外调用 `inject()` 时抛出。 */
export class InjectionContextError extends AppError {
  constructor(tokenName: string) {
    super(
      `inject(${tokenName}) was called outside construction. inject() only works in a field initializer or constructor of a class the container builds.`,
    );
  }
}

/** 配置文件加载、解析、合并校验或 `getOrThrow()` 缺失键时抛出。 */
export class ConfigError extends AppError {
  constructor(message: string, options?: ErrorOptions) {
    super(message, options);
  }
}
