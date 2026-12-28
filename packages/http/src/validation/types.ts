// @sunxjs/transform-ignore
import type { BunRequest } from "bun";
import type { HttpStatusCode } from "../errors/index.ts";
import type { HttpContext, RouteInfo } from "../types.ts";

/** Generic read-only JSON Schema object representation. */
export type JsonSchema = Readonly<Record<string, unknown>>;

/** Request input sources eligible for route schema validation. */
export type SchemaSource = "params" | "query" | "headers" | "body";

/**
 * Runtime strategy for declared route `response` schemas:
 * - `"strip"`: precompile a single-pass whitelist JSON serializer to drop undeclared properties.
 * - `"validate"`: validate output against the schema at runtime (500 on mismatch), then strip.
 * - `"none"`: metadata/OpenAPI only; zero runtime overhead.
 */
export type ResponseSchemaMode = "strip" | "validate" | "none";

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

/** Standard Schema v1 specification interface (supported by Zod v4, Valibot, ArkType, etc.). */
export interface StandardSchemaV1<Input = unknown, Output = Input> {
  readonly "~standard": StandardSchemaV1Props<Input, Output>;
}

export interface StandardSchemaV1Props<Input = unknown, Output = Input> {
  readonly version: 1;
  readonly vendor: string;
  readonly validate: (value: unknown) => SchemaResult<Output> | Promise<SchemaResult<Output>>;
  readonly types?: { readonly input: Input; readonly output: Output };
  readonly jsonSchema?: StandardJsonSchemaConverter;
}

/** Request metadata forwarded to `@sunxjs/http` `SchemaAdapter.validate()`. */
export interface SchemaContext {
  readonly source: SchemaSource | "response";
  readonly request: BunRequest;
  readonly route: RouteInfo;
}

/** Native `@sunxjs/http` adapter wrapper for schema libraries without Standard Schema v1. */
export interface SchemaAdapter<T = unknown> {
  readonly "~sunx.schema": "adapter";
  readonly validate: (
    value: unknown,
    context: SchemaContext,
  ) => SchemaResult<T> | Promise<SchemaResult<T>>;
  readonly jsonSchema?: JsonSchema;
}

export type HttpSchema<T = unknown> = StandardSchemaV1<unknown, T> | SchemaAdapter<T>;

/** Upload safety limits enforced while decoding `multipart/form-data` bodies. */
export interface MultipartLimits {
  readonly maxFileSize?: number;
  readonly maxFiles?: number;
  readonly allowedMimeTypes?: readonly string[];
}

/** Declarative per-route validation, response serialization, and metadata options. */
export interface RouteSchemas<Path extends string = string> {
  /** Optional route path template reused by single-arg `@Get(schemaWithPath)`. */
  readonly path?: Path;
  readonly params?: HttpSchema;
  readonly query?: HttpSchema;
  readonly headers?: HttpSchema;
  readonly body?: HttpSchema;
  readonly response?: HttpSchema | Readonly<Record<number, HttpSchema>>;
  /**
   * Overrides the module-level `responseMode` (default `"strip"`):
   * - `"strip"`: whitelist-serialize using compiled JSON Schema encoder.
   * - `"validate"`: validate at runtime (500 on failure, details hidden) then strip.
   * - `"none"`: OpenAPI generation only.
   */
  readonly responseMode?: ResponseSchemaMode;
  readonly status?: HttpStatusCode | (number & {});
  readonly responseHeaders?: Bun.HeadersInit;
  readonly timeout?: number;
  /**
   * 显式声明为纯常量同步 GET/HEAD 端点：启动期预渲染一次并在无全局中间件/无 `onSettled` 时
   * 直接注册为 `Bun.serve({ routes })` 原生静态 `Response`（零 JS 唤醒）。
   */
  readonly static?: boolean;
  readonly preserveRawBody?: boolean;
  readonly limits?: MultipartLimits;
}

export type RouteInputSchemas = RouteSchemas;

export interface RouteInputJsonSchemas {
  readonly params?: JsonSchema;
  readonly query?: JsonSchema;
  readonly headers?: JsonSchema;
  readonly body?: JsonSchema;
}

export interface RouteInput {
  readonly params?: unknown;
  readonly query?: unknown;
  readonly headers?: unknown;
  readonly body?: unknown;
}

export interface HttpValidationIssue extends SchemaIssue {
  readonly source: SchemaSource;
}

export interface RouteInputJsonSchemaReport {
  readonly jsonSchemas?: RouteInputJsonSchemas;
  readonly missing: readonly SchemaSource[];
}

/** Vendor hook registered via `registerJsonSchemaConverter()` for OpenAPI / response stripping. */
export type JsonSchemaConverterFn = (
  schema: StandardSchemaV1,
  target: "input" | "output",
) => JsonSchema | undefined;

/** Fast synchronous JSON encoder returning `null` when no schema matches the HTTP status. */
export type SyncResponseSerializer = (value: unknown, status: number) => string | undefined | null;

/** Compiled per-route response validation + whitelist serialization handles. */
export interface CompiledResponseProcessor {
  readonly syncSerializer: SyncResponseSerializer | undefined;
  readonly usesContext?: boolean;
  readonly processAndSerialize:
    | ((
        value: unknown,
        status: number,
        ctx: HttpContext,
      ) => string | undefined | null | Promise<string | undefined | null>)
    | undefined;
}

export type JsonValueEncoder = (value: unknown) => string | undefined;
