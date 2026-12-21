/**
 * `@sunxjs/testing` 领域异常基类。
 * 遵循 `design/conventions.md`：`name` 固定为类名（`new.target.name`）。
 */
export class TestingError extends Error {
  constructor(message: string, options?: ErrorOptions) {
    super(message, options);
    this.name = new.target.name;
  }
}

/** 测试模块配置或运行环境缺失（如未安装可选 `@sunxjs/http`）时抛出。 */
export class TestingConfigurationError extends TestingError {
  constructor(message: string, options?: ErrorOptions) {
    super(message, options);
  }
}

/** HTTP / 事件断言失败时抛出，保留 `expected` / `actual` 便于诊断。 */
export class TestingAssertionError extends TestingError {
  readonly expected?: unknown;
  readonly actual?: unknown;

  constructor(
    message: string,
    options?: ErrorOptions & { readonly expected?: unknown; readonly actual?: unknown },
  ) {
    super(message, options?.cause === undefined ? undefined : { cause: options.cause });
    if (options && "expected" in options) this.expected = options.expected;
    if (options && "actual" in options) this.actual = options.actual;
  }
}
