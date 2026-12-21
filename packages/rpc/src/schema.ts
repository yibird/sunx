import { RpcConfigurationError, RpcValidationError, type RpcValidationIssue } from "./errors.ts";

/** Standard Schema v1 路径段。 */
export type StandardSchemaPathSegment = PropertyKey | { readonly key: PropertyKey };

export interface StandardSchemaIssue {
  readonly message: string;
  readonly path?: readonly StandardSchemaPathSegment[] | undefined;
}

export type StandardSchemaResult<Output> =
  | { readonly value: Output; readonly issues?: undefined }
  | { readonly issues: readonly StandardSchemaIssue[] };

/** 零依赖 Standard Schema v1 协议接口（直接兼容 Zod v3.24+/v4、Valibot、ArkType 等）。 */
export interface StandardSchemaV1<Input = unknown, Output = Input> {
  readonly "~standard": {
    readonly version: 1;
    readonly vendor: string;
    readonly validate: (
      value: unknown,
    ) => StandardSchemaResult<Output> | Promise<StandardSchemaResult<Output>>;
    readonly types?: {
      readonly input: Input;
      readonly output: Output;
    };
  };
}

/** 零依赖 `@sunxjs/http` SchemaAdapter 结构化契约（如 `typebox(...)`）。 */
export interface RpcSchemaAdapter<Output = unknown> {
  readonly "~sunx.schema": "adapter";
  readonly validate: (
    value: unknown,
    context: { readonly source: "body"; readonly request: Request; readonly route: unknown },
  ) => StandardSchemaResult<Output> | Promise<StandardSchemaResult<Output>>;
}

/** 轻量函数式校验器（无第三方库时可直接传入纯 TypeScript 校验函数）。 */
export type RpcValidatorFn<Output = unknown> = (value: unknown) => Output | Promise<Output>;

/** RPC 过程支持的输入/输出 Schema 类型：Standard Schema v1、SchemaAdapter 或纯校验函数。 */
export type RpcSchema<Input = unknown, Output = Input> =
  StandardSchemaV1<Input, Output> | RpcSchemaAdapter<Output> | RpcValidatorFn<Output>;

/** 推导 RPC 过程输入类型（客户端传入类型）。 */
export type InferRpcInput<S> =
  S extends StandardSchemaV1<infer I, unknown>
    ? I
    : S extends RpcSchemaAdapter<infer O>
      ? O
      : S extends RpcValidatorFn<infer O>
        ? O
        : void;

/** 推导 RPC 过程输出类型（服务端处理器读取类型）。 */
export type InferRpcOutput<S> =
  S extends StandardSchemaV1<unknown, infer O>
    ? O
    : S extends RpcSchemaAdapter<infer O>
      ? O
      : S extends RpcValidatorFn<infer O>
        ? O
        : void;

function isSchemaAdapter(value: unknown): value is RpcSchemaAdapter {
  return (
    value !== null &&
    (typeof value === "object" || typeof value === "function") &&
    (value as { "~sunx.schema"?: unknown })["~sunx.schema"] === "adapter" &&
    typeof (value as { validate?: unknown }).validate === "function"
  );
}

export function isStandardSchema(value: unknown): value is StandardSchemaV1 {
  if (value === null || (typeof value !== "object" && typeof value !== "function")) return false;
  const standard = (value as { "~standard"?: unknown })["~standard"];
  return (
    typeof standard === "object" &&
    standard !== null &&
    (standard as { version?: unknown }).version === 1 &&
    typeof (standard as { validate?: unknown }).validate === "function"
  );
}

export function assertRpcSchema(schema: unknown, label: string): asserts schema is RpcSchema {
  if (isStandardSchema(schema) || isSchemaAdapter(schema) || typeof schema === "function") return;
  throw new RpcConfigurationError(
    `RPC ${label} schema must be a Standard Schema v1 object (Zod/Valibot/ArkType), a SchemaAdapter (~sunx.schema), or a validator function.`,
  );
}

function normalizePath(
  path: readonly StandardSchemaPathSegment[] | undefined,
): readonly (string | number)[] | undefined {
  if (!path || path.length === 0) return undefined;
  return path.map((segment) => {
    const raw =
      typeof segment === "object" && segment !== null && "key" in segment ? segment.key : segment;
    return typeof raw === "number" ? raw : String(raw);
  });
}

/** 执行输入或输出校验，失败时抛出结构化 `RpcValidationError`。 */
export async function validateRpcValue<T>(
  schema: RpcSchema<unknown, T>,
  value: unknown,
  direction: "input" | "output",
): Promise<T> {
  if (isStandardSchema(schema) || isSchemaAdapter(schema)) {
    let result: StandardSchemaResult<T>;
    try {
      result = (await (isStandardSchema(schema)
        ? schema["~standard"].validate(value)
        : schema.validate(value, {
            source: "body",
            request: undefined as unknown as Request,
            route: undefined,
          }))) as StandardSchemaResult<T>;
    } catch (error) {
      throw new RpcValidationError(
        direction,
        [{ message: error instanceof Error ? error.message : String(error) }],
        undefined,
        { cause: error },
      );
    }
    if (result.issues !== undefined) {
      const issues: RpcValidationIssue[] = result.issues.map((issue) => ({
        message: issue.message,
        ...(issue.path !== undefined ? { path: normalizePath(issue.path) } : {}),
      }));
      throw new RpcValidationError(direction, issues);
    }
    return result.value;
  }

  try {
    return await schema(value);
  } catch (error) {
    if (error instanceof RpcValidationError) throw error;
    throw new RpcValidationError(
      direction,
      [{ message: error instanceof Error ? error.message : String(error) }],
      undefined,
      { cause: error },
    );
  }
}
