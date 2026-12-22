// @sunxjs/transform-ignore
import { errorMessage } from "../internal/error.ts";
import { isPlainObject } from "../internal/object.ts";
import { ConfigError } from "../error.ts";
import type {
  StandardSchemaIssue,
  StandardSchemaResult,
  StandardSchemaV1,
  ConfigSchema,
} from "./types.ts";
import { cloneAndValidateConfigValue } from "./merge.ts";

function formatSchemaIssue(issue: StandardSchemaIssue): string {
  if (!issue.path || issue.path.length === 0) return issue.message;
  const path = issue.path
    .map((segment) =>
      String(
        typeof segment === "object" && segment !== null && "key" in segment ? segment.key : segment,
      ),
    )
    .join(".");
  return `${path}: ${issue.message}`;
}

export async function validateWithSchema(
  values: Record<string, unknown>,
  schema: ConfigSchema,
): Promise<Record<string, unknown>> {
  if (typeof schema === "function") {
    let output: unknown;
    try {
      output = await schema(values);
    } catch (cause) {
      if (cause instanceof ConfigError) throw cause;
      const detail = errorMessage(cause);
      throw new ConfigError(`Configuration validation failed: ${detail}`, { cause });
    }
    if (isPlainObject(output)) {
      return cloneAndValidateConfigValue(output) as Record<string, unknown>;
    }
    return values;
  }
  const standard =
    typeof schema === "object" && schema !== null
      ? (schema as StandardSchemaV1)["~standard"]
      : undefined;
  if (!standard || typeof standard.validate !== "function") {
    throw new ConfigError(
      "Configuration schema must be a Standard Schema v1 object or a validator function.",
    );
  }
  let result: StandardSchemaResult;
  try {
    result = await standard.validate(values);
  } catch (cause) {
    if (cause instanceof ConfigError) throw cause;
    const detail = errorMessage(cause);
    throw new ConfigError(`Configuration validation failed: ${detail}`, { cause });
  }
  if (result && typeof result === "object" && "issues" in result && result.issues) {
    const detail = result.issues.map(formatSchemaIssue).join("; ") || "invalid configuration";
    throw new ConfigError(`Configuration validation failed: ${detail}`, { cause: result.issues });
  }
  const output =
    result && typeof result === "object" && "value" in result ? result.value : undefined;
  if (isPlainObject(output)) {
    return cloneAndValidateConfigValue(output) as Record<string, unknown>;
  }
  return values;
}
