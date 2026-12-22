import { extractJsonSchema, type HttpSchema } from "@sunxjs/http";
import type { JsonSchema } from "../types.ts";
import { isPlainObject } from "./refs.ts";
import type { Warnings } from "./warnings.ts";

export const permissive = (reason: string): JsonSchema => ({
  description: `Not documented: ${reason}`,
});

/**
 * 识别 Standard Schema v1 对象或函数（如 ArkType 的 Schema 即为可调用函数，
 * 与 `@sunxjs/http/src/validation/schema.ts` 的 `isStandardSchema` 判定保持一致）。
 */
export const hasStandardJsonSchema = (
  value: unknown,
): value is {
  readonly "~standard": {
    readonly version: 1;
    readonly vendor: string;
    readonly jsonSchema?: {
      readonly input?: (options: { readonly target: string }) => JsonSchema;
      readonly output?: (options: { readonly target: string }) => JsonSchema;
    };
  };
} => {
  if (value === null || (typeof value !== "object" && typeof value !== "function")) return false;
  const standard = (value as { "~standard"?: unknown })["~standard"];
  return (
    typeof standard === "object" &&
    standard !== null &&
    (standard as { version?: unknown }).version === 1
  );
};

/** 识别 `@sunxjs/http` 的 `SchemaAdapter`（同时兼容对象与函数形态）。 */
export const hasAdapterJsonSchema = (
  value: unknown,
): value is { readonly jsonSchema?: JsonSchema } =>
  value !== null &&
  (typeof value === "object" || typeof value === "function") &&
  (value as { "~sunx.schema"?: unknown })["~sunx.schema"] === "adapter" &&
  typeof (value as { validate?: unknown }).validate === "function";

/**
 * 响应 Schema 只用于文档。Standard Schema 使用 output 方向；无法转换、抛错或返回非对象时
 * 均记录 warning 并降级为宽松 Schema，不阻断整体文档生成。
 */
export const responseJsonSchema = (
  schema: HttpSchema | JsonSchema,
  label: string,
  warnings: Warnings,
): JsonSchema => {
  if (hasStandardJsonSchema(schema)) {
    const vendor = schema["~standard"].vendor;
    const output = schema["~standard"].jsonSchema?.output;
    if (typeof output === "function") {
      try {
        const converted = output({ target: "draft-2020-12" });
        if (isPlainObject(converted)) return converted;
        warnings.add(
          `${label}: response schema vendor "${vendor}" returned a non-object JSON Schema; the response body is documented as permissive.`,
        );
      } catch (error) {
        warnings.add(
          `${label}: response schema conversion failed - ${error instanceof Error ? error.message : String(error)}.`,
        );
      }
      return permissive(`"${vendor}" response schema could not be converted to JSON Schema.`);
    }
    if (typeof schema["~standard"].jsonSchema?.input !== "function") {
      const extracted = extractJsonSchema(schema as HttpSchema, "output");
      if (isPlainObject(extracted)) return extracted;
    }
    warnings.add(
      `${label}: response schema vendor "${vendor}" has no JSON Schema output converter; the response body is documented as permissive.`,
    );
    return permissive(`"${vendor}" response schema cannot be converted to JSON Schema.`);
  }

  if (hasAdapterJsonSchema(schema)) {
    const extracted = extractJsonSchema(schema as HttpSchema, "output");
    if (isPlainObject(extracted)) return extracted;
    warnings.add(
      `${label}: response SchemaAdapter has no jsonSchema; the response body is documented as permissive.`,
    );
    return permissive("the response SchemaAdapter did not provide a JSON Schema.");
  }

  if (isPlainObject(schema)) return schema;
  warnings.add(`${label}: response schema is not an object; it is documented as permissive.`);
  return permissive("the response schema is not a JSON Schema object.");
};
