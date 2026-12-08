import type { BunRequest } from "bun";
import { HttpDefinitionError } from "../error/errors.ts";
import type { HttpStatusCode } from "../error/status.ts";
import type { RouteInfo } from "../types.ts";

/** 原生 JSON Schema 形状；实际执行校验仍由 Adapter 提供。 */
export type JsonSchema = Readonly<Record<string, unknown>>;

export type SchemaSource = "params" | "query" | "headers" | "body";
export type SchemaPathSegment = PropertyKey | { readonly key: PropertyKey };

export interface SchemaIssue {
  readonly message: string;
  readonly path?: readonly SchemaPathSegment[] | undefined;
}

export interface SchemaSuccess<T> {
  readonly value: T;
  readonly issues?: undefined;
}

export interface SchemaFailure {
  readonly issues: readonly SchemaIssue[];
}

export type SchemaResult<T> = SchemaSuccess<T> | SchemaFailure;

export type StandardJsonSchemaTarget = "draft-2020-12" | "draft-07" | "openapi-3.0" | (string & {});

/** Standard Schema 生态可选的 JSON Schema 转换器。 */
export interface StandardJsonSchemaConverter {
  readonly input: (options: {
    readonly target: StandardJsonSchemaTarget;
    readonly libraryOptions?: Readonly<Record<string, unknown>>;
  }) => JsonSchema;
  readonly output?: (options: {
    readonly target: StandardJsonSchemaTarget;
    readonly libraryOptions?: Readonly<Record<string, unknown>>;
  }) => JsonSchema;
}

/** Standard Schema v1 的结构化接口；不依赖任何具体验证器。 */
export interface StandardSchemaV1<Input = unknown, Output = Input> {
  readonly "~standard": StandardSchemaV1Props<Input, Output>;
}

export interface StandardSchemaV1Props<Input = unknown, Output = Input> {
  readonly version: 1;
  readonly vendor: string;
  readonly validate: (value: unknown) => SchemaResult<Output> | Promise<SchemaResult<Output>>;
  readonly types?: { readonly input: Input; readonly output: Output };
  /** Zod、ArkType 等验证器提供的可选 JSON Schema 转换器。 */
  readonly jsonSchema?: StandardJsonSchemaConverter;
}

/** Adapter 收到的请求元数据；用于需要区分 params/query/body 的验证器。 */
export interface SchemaContext {
  readonly source: SchemaSource;
  readonly request: BunRequest;
  readonly route: RouteInfo;
}

/**
 * 自定义验证器适配器。规范要求：验证失败返回 issues，不以抛错表达业务校验失败。
 * `jsonSchema` 是可选的 OpenAPI 元数据，不参与运行时校验。
 */
export interface SchemaAdapter<T = unknown> {
  readonly "~sunx.schema": "adapter";
  readonly validate: (
    value: unknown,
    context: SchemaContext,
  ) => SchemaResult<T> | Promise<SchemaResult<T>>;
  readonly jsonSchema?: JsonSchema;
}

export type HttpSchema<T = unknown> = StandardSchemaV1<unknown, T> | SchemaAdapter<T>;

/** Multipart 文件上传限制配置；超限时自动抛出 413 / 415 `HttpError`。 */
export interface MultipartLimits {
  /** 单个上传文件的最大字节数（正整数）；超出返回 413 `HttpError`。 */
  readonly maxFileSize?: number;
  /** 单次请求允许上传的最大文件数（非负整数）；超出返回 413 `HttpError`。 */
  readonly maxFiles?: number;
  /** 允许的文件 MIME 类型白名单（支持精确匹配如 `"image/png"` 或通配如 `"image/*"`）；不匹配返回 415 `HttpError`。 */
  readonly allowedMimeTypes?: readonly string[];
}

/**
 * 路由声明：输入源 Schema 直接作为 `@Get`/`@Post`/... 的第二个参数，不再包一层 `schema`。
 * 未声明的输入源不会被读取；处理器通过 `Input<S>` 读取转换后的值。
 */
export interface RouteSchemas {
  readonly params?: HttpSchema;
  readonly query?: HttpSchema;
  readonly headers?: HttpSchema;
  readonly body?: HttpSchema;
  /** 成功状态码；缺省时 POST 201、其它 200、空值 204。 */
  readonly status?: HttpStatusCode | (number & {});
  /** 响应头覆盖；输入头 Schema 使用 `headers`。 */
  readonly responseHeaders?: Bun.HeadersInit;
  /** 覆盖全局超时（毫秒）；0 表示该路由不超时。 */
  readonly timeoutMs?: number;
  /** 为 `true` 时在校验 `body` 前克隆请求以保留原始 `input.req` 请求体；默认 `false` 直接读取以降低内存开销。 */
  readonly preserveRawBody?: boolean;
  /** Multipart 文件上传大小、数量与 MIME 类型限制。 */
  readonly limits?: MultipartLimits;
}

/** 内部聚合报告使用的窄视图；公共类型是 {@link RouteSchemas}。 */
export type RouteInputSchemas = RouteSchemas;

export interface RouteInputJsonSchemas {
  readonly params?: JsonSchema;
  readonly query?: JsonSchema;
  readonly headers?: JsonSchema;
  readonly body?: JsonSchema;
}

/** 校验器内部的输入缓冲区；处理器看到的是 {@link Input} 视图。 */
export interface RouteInput {
  readonly params?: unknown;
  readonly query?: unknown;
  readonly headers?: unknown;
  readonly body?: unknown;
}

export interface HttpValidationIssue extends SchemaIssue {
  readonly source: SchemaSource;
}

export function isStandardSchema(value: unknown): value is StandardSchemaV1 {
  if (value === null || (typeof value !== "object" && typeof value !== "function")) return false;
  const standard = (value as { "~standard"?: unknown })["~standard"];
  return (
    !!standard &&
    typeof standard === "object" &&
    (standard as { version?: unknown }).version === 1 &&
    typeof (standard as { validate?: unknown }).validate === "function"
  );
}

export function isSchemaAdapter(value: unknown): value is SchemaAdapter {
  return (
    value !== null &&
    (typeof value === "object" || typeof value === "function") &&
    (value as { "~sunx.schema"?: unknown })["~sunx.schema"] === "adapter" &&
    typeof (value as { validate?: unknown }).validate === "function"
  );
}

/** 为不实现 Standard Schema 的验证器提供结构化输入/输出适配。 */
export function createSchemaAdapter<T>(
  validate: SchemaAdapter<T>["validate"],
  options: { readonly jsonSchema?: JsonSchema } = {},
): SchemaAdapter<T> {
  return Object.freeze({
    "~sunx.schema": "adapter" as const,
    validate,
    ...(options.jsonSchema === undefined ? {} : { jsonSchema: options.jsonSchema }),
  });
}

export function assertHttpSchema(value: unknown, source: string): asserts value is HttpSchema {
  if (isStandardSchema(value) || isSchemaAdapter(value)) return;
  throw new HttpDefinitionError(
    `Route input "${source}" must be a Standard Schema v1 compatible schema or a @sunx/http SchemaAdapter.`,
  );
}

export function assertRouteSchemas(schemas: RouteSchemas | undefined): void {
  if (schemas === undefined) return;
  if (!schemas || typeof schemas !== "object" || Array.isArray(schemas)) {
    throw new HttpDefinitionError("Route schemas must be an object.");
  }
  if ("schema" in schemas) {
    throw new HttpDefinitionError(
      'Pass route schemas directly as the second decorator argument, e.g. @Get("/:id", { params: UserId }), not { schema: { ... } }.',
    );
  }
  if (schemas.params !== undefined) assertHttpSchema(schemas.params, "params");
  if (schemas.query !== undefined) assertHttpSchema(schemas.query, "query");
  if (schemas.headers !== undefined) assertHttpSchema(schemas.headers, "headers");
  if (schemas.body !== undefined) assertHttpSchema(schemas.body, "body");
  if (
    schemas.status !== undefined &&
    (!Number.isInteger(schemas.status) || schemas.status < 200 || schemas.status > 599)
  ) {
    throw new HttpDefinitionError("Route status must be an integer between 200 and 599.");
  }
  if (
    schemas.timeoutMs !== undefined &&
    (!Number.isFinite(schemas.timeoutMs) || schemas.timeoutMs < 0)
  ) {
    throw new HttpDefinitionError("Route timeoutMs must be a non-negative finite number.");
  }
  if (schemas.preserveRawBody !== undefined && typeof schemas.preserveRawBody !== "boolean") {
    throw new HttpDefinitionError("Route preserveRawBody must be a boolean.");
  }
  if (schemas.limits !== undefined) {
    const limits = schemas.limits;
    if (!limits || typeof limits !== "object" || Array.isArray(limits)) {
      throw new HttpDefinitionError("Route limits must be an object.");
    }
    if (
      limits.maxFileSize !== undefined &&
      (!Number.isInteger(limits.maxFileSize) || limits.maxFileSize <= 0)
    ) {
      throw new HttpDefinitionError("Route limits.maxFileSize must be a positive integer.");
    }
    if (
      limits.maxFiles !== undefined &&
      (!Number.isInteger(limits.maxFiles) || limits.maxFiles < 0)
    ) {
      throw new HttpDefinitionError("Route limits.maxFiles must be a non-negative integer.");
    }
    if (limits.allowedMimeTypes !== undefined) {
      if (
        !Array.isArray(limits.allowedMimeTypes) ||
        limits.allowedMimeTypes.some((item) => typeof item !== "string" || item.trim().length === 0)
      ) {
        throw new HttpDefinitionError(
          "Route limits.allowedMimeTypes must be an array of non-empty MIME type strings.",
        );
      }
    }
  }
}

const SCHEMA_SOURCES = ["params", "query", "headers", "body"] as const;

function jsonSchemaOf(schema: HttpSchema | undefined): JsonSchema | undefined {
  if (schema === undefined) return undefined;
  if (isSchemaAdapter(schema)) return schema.jsonSchema;
  if (!isStandardSchema(schema)) return undefined;
  const converter = (schema["~standard"] as { jsonSchema?: unknown }).jsonSchema;
  if (
    !converter ||
    typeof converter !== "object" ||
    typeof (converter as StandardJsonSchemaConverter).input !== "function"
  ) {
    return undefined;
  }
  try {
    const value = (converter as StandardJsonSchemaConverter).input({ target: "draft-2020-12" });
    return value && typeof value === "object" && !Array.isArray(value) ? value : undefined;
  } catch {
    // JSON Schema 转换是可选元数据；验证仍按 Standard Schema 执行。
    return undefined;
  }
}

/** JSON Schema 提取结果：成功转换的源与被声明但无法转换的源分开报告。 */
export interface RouteInputJsonSchemaReport {
  readonly jsonSchemas?: RouteInputJsonSchemas;
  readonly missing: readonly SchemaSource[];
}

const EMPTY_MISSING: readonly SchemaSource[] = Object.freeze([]);

/** 一次遍历同时得到 JSON Schema 与无法转换的已声明输入源。 */
export function inputJsonSchemaReport(
  schemas: RouteInputSchemas | undefined,
): RouteInputJsonSchemaReport {
  if (!schemas) return { missing: EMPTY_MISSING };
  const output: {
    params?: JsonSchema;
    query?: JsonSchema;
    headers?: JsonSchema;
    body?: JsonSchema;
  } = {};
  const missing: SchemaSource[] = [];
  for (const source of SCHEMA_SOURCES) {
    if (schemas[source] === undefined) continue;
    const value = jsonSchemaOf(schemas[source]);
    if (value === undefined) missing.push(source);
    else output[source] = value;
  }
  return {
    ...(Object.keys(output).length === 0 ? {} : { jsonSchemas: Object.freeze(output) }),
    missing: missing.length === 0 ? EMPTY_MISSING : Object.freeze(missing),
  };
}
