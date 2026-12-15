/**
 * `@sunxjs/openapi` 类型化错误基类；调用方应使用 `instanceof` 分支判断，不要解析消息文本。
 */
export class OpenApiError extends Error {
  constructor(message: string, options?: ErrorOptions) {
    super(message, options);
    this.name = "OpenApiError";
  }
}

export class OpenApiDefinitionError extends OpenApiError {
  constructor(message: string, options?: ErrorOptions) {
    super(message, options);
    this.name = "OpenApiDefinitionError";
  }
}
