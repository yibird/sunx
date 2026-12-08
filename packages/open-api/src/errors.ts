/**
 * 稳定错误码；发布后不重命名、不复用。`SXO6xxx` 归 @sunx/openapi。
 * 调用方用 `code` 分类，不要解析消息文本。
 */
export const OPENAPI_ERROR_CODES = Object.freeze({
  OpenApi: "SXO6000",
  Definition: "SXO6001",
} as const);

export type OpenApiErrorCode = (typeof OPENAPI_ERROR_CODES)[keyof typeof OPENAPI_ERROR_CODES];

export class OpenApiError extends Error {
  readonly code: OpenApiErrorCode = OPENAPI_ERROR_CODES.OpenApi;

  constructor(message: string, options?: ErrorOptions) {
    super(message, options);
    this.name = "OpenApiError";
  }
}

export class OpenApiDefinitionError extends OpenApiError {
  override readonly code: OpenApiErrorCode = OPENAPI_ERROR_CODES.Definition;

  constructor(message: string, options?: ErrorOptions) {
    super(message, options);
    this.name = "OpenApiDefinitionError";
  }
}
