// @sunxjs/transform-ignore
import type { StaticDecode, TSchema } from "@sinclair/typebox";
import { TypeCompiler } from "@sinclair/typebox/compiler";
import { Value } from "@sinclair/typebox/value";
import { createFastSchemaAdapter } from "./schema.ts";
import type { JsonSchema, SchemaIssue, SchemaPathSegment } from "./types.ts";
import { isArray, isError } from "@sunxjs/core/internal";

function pointerPath(path: string): readonly SchemaPathSegment[] | undefined {
  if (!path) return undefined;
  return path
    .slice(1)
    .split("/")
    .map((part) => {
      const key = part.replaceAll("~1", "/").replaceAll("~0", "~");
      if (/^(0|[1-9]\d*)$/.test(key)) {
        const numeric = Number(key);
        if (Number.isSafeInteger(numeric)) return numeric;
      }
      return key;
    });
}

const TRANSFORM_KIND = Symbol.for("TypeBox.Transform");

function hasTypeBoxTransform(node: unknown, seen = new Set<object>()): boolean {
  if (!node || typeof node !== "object") return false;
  if (seen.has(node)) return false;
  seen.add(node);
  if (TRANSFORM_KIND in node) return true;
  if (isArray(node)) {
    for (const item of node) if (hasTypeBoxTransform(item, seen)) return true;
    return false;
  }
  for (const val of Object.values(node)) {
    if (hasTypeBoxTransform(val, seen)) return true;
  }
  return false;
}

export function typebox<const T extends TSchema>(schema: T) {
  const compiled = TypeCompiler.Compile(schema);
  const hasTransform = hasTypeBoxTransform(schema);
  return createFastSchemaAdapter<StaticDecode<T>>(
    (value) => {
      try {
        if (compiled.Check(value)) {
          return {
            value: (hasTransform ? compiled.Decode(value) : value) as StaticDecode<T>,
          };
        }
      } catch (cause) {
        return {
          issues: [{ message: isError(cause) ? cause.message : "Invalid TypeBox value" }],
        };
      }
      let prepared: unknown;
      try {
        prepared = Value.Convert(
          schema,
          Value.Default(schema, Value.Clean(schema, Value.Clone(value))),
        );
      } catch (cause) {
        return {
          issues: [{ message: isError(cause) ? cause.message : "Invalid TypeBox value" }],
        };
      }
      if (compiled.Check(prepared)) {
        try {
          return {
            value: (hasTransform ? compiled.Decode(prepared) : prepared) as StaticDecode<T>,
          };
        } catch (cause) {
          return {
            issues: [{ message: isError(cause) ? cause.message : "Invalid TypeBox value" }],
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
      if (issues.length === 0) issues.push({ message: "Invalid TypeBox value" });
      return { issues };
    },
    {
      jsonSchema: schema as unknown as JsonSchema,
      ...(hasTransform
        ? {}
        : {
            fastCheck(value: unknown): boolean {
              try {
                return compiled.Check(value);
              } catch {
                return false;
              }
            },
          }),
    },
  );
}
