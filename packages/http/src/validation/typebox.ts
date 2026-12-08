import type { StaticDecode, TSchema } from "@sinclair/typebox";
import { TypeCompiler } from "@sinclair/typebox/compiler";
import { Value } from "@sinclair/typebox/value";
import {
  createSchemaAdapter,
  type JsonSchema,
  type SchemaIssue,
  type SchemaPathSegment,
} from "./schema.ts";

/** 将 RFC 6901 JSON Pointer 转为路径段数组，仅对安全非负整数索引转为数字。 */
function pointerPath(path: string): readonly SchemaPathSegment[] | undefined {
  if (!path) return undefined;
  return path
    .slice(1)
    .split("/")
    .map((part) => {
      const key = part.replace(/~1/g, "/").replace(/~0/g, "~");
      if (/^(0|[1-9]\d*)$/.test(key)) {
        const numeric = Number(key);
        if (Number.isSafeInteger(numeric)) return numeric;
      }
      return key;
    });
}

/**
 * TypeBox 适配器：在创建时通过 `TypeCompiler.Compile` 预编译校验器以提升吞吐，
 * 运行期按 Clone → Clean → Default → Convert 预处理后再执行 Check/Decode/Errors，
 * 确保已可转换或带默认值的字段在兄弟字段失败时不会产生误报，并将原生 Schema 暴露给 OpenAPI。
 *
 * `@sinclair/typebox` 是可选 peer dependency，只有导入本子路径时才需要安装。
 */
export function typebox<const T extends TSchema>(schema: T) {
  const compiled = TypeCompiler.Compile(schema);
  return createSchemaAdapter<StaticDecode<T>>(
    (value) => {
      let prepared: unknown;
      try {
        // 遵循 TypeBox ParseDefault 阶段顺序：先克隆并清理多余字段，再补默认值与类型转换。
        prepared = Value.Convert(
          schema,
          Value.Default(schema, Value.Clean(schema, Value.Clone(value))),
        );
      } catch (cause) {
        return {
          issues: [{ message: cause instanceof Error ? cause.message : "Invalid TypeBox value" }],
        };
      }

      if (compiled.Check(prepared)) {
        try {
          return { value: compiled.Decode(prepared) as StaticDecode<T> };
        } catch (cause) {
          return {
            issues: [{ message: cause instanceof Error ? cause.message : "Invalid TypeBox value" }],
          };
        }
      }

      const issues: SchemaIssue[] = [];
      for (const error of compiled.Errors(prepared)) {
        const path = pointerPath(error.path);
        issues.push(
          path === undefined ? { message: error.message } : { message: error.message, path },
        );
      }
      if (issues.length === 0) {
        issues.push({ message: "Invalid TypeBox value" });
      }
      return { issues };
    },
    { jsonSchema: schema as unknown as JsonSchema },
  );
}
