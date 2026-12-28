// @sunxjs/transform-ignore
import { HttpDefinitionError } from "../errors/index.ts";
import type {
  HttpSchema,
  JsonSchema,
  JsonSchemaConverterFn,
  RouteInputJsonSchemaReport,
  RouteInputSchemas,
  RouteSchemas,
  SchemaAdapter,
  SchemaSource,
  StandardJsonSchemaConverter,
  StandardSchemaV1,
} from "./types.ts";
import { isArray, isBoolean, isFunc, isObject, isString } from "@sunxjs/core/internal";

const SOURCES = ["params", "query", "headers", "body"] as const;
const ROUTE_OPTIONS = new Set<string>([
  ...SOURCES,
  "path",
  "response",
  "responseMode",
  "status",
  "responseHeaders",
  "timeout",
  "static",
  "preserveRawBody",
  "limits",
] satisfies (keyof RouteSchemas)[]);
const EMPTY_MISSING: readonly SchemaSource[] = Object.freeze([]);
const isObjOrFn = (v: unknown) => v !== null && (typeof v === "object" || isFunc(v));

const vendorJsonSchemaConverters = new Map<string, JsonSchemaConverterFn>();

/** @internal Optional zero-allocation boolean fast-check attached to pure non-transform adapters (e.g. TypeBox). */
export const FAST_SCHEMA_CHECK = Symbol.for("sunx:http:fast-check");

/** Checks whether a value is a plain JSON Schema object (non-null, non-array object). */
export const isJsonSchemaObject = (val: unknown): val is JsonSchema =>
  isObject(val) && !isArray(val);

/** Checks whether a value implements the Standard Schema v1 (`~standard`) protocol. */
export function isStandardSchema(value: unknown): value is StandardSchemaV1 {
  if (!isObjOrFn(value)) return false;
  const std = (value as { "~standard"?: unknown })["~standard"];
  return (
    !!std &&
    typeof std === "object" &&
    (std as { version?: unknown }).version === 1 &&
    isFunc((std as { validate?: unknown }).validate)
  );
}

/** Checks whether a value is a `@sunxjs/http` `SchemaAdapter`. */
export const isSchemaAdapter = (value: unknown): value is SchemaAdapter =>
  isObjOrFn(value) &&
  (value as { "~sunx.schema"?: unknown })["~sunx.schema"] === "adapter" &&
  isFunc((value as { validate?: unknown }).validate);

/** Wraps a custom validator function into a frozen `@sunxjs/http` `SchemaAdapter`. */
export const createSchemaAdapter = <T>(
  validate: SchemaAdapter<T>["validate"],
  options: { readonly jsonSchema?: JsonSchema } = {},
): SchemaAdapter<T> =>
  Object.freeze({
    "~sunx.schema": "adapter" as const,
    validate,
    ...(options.jsonSchema === undefined ? {} : { jsonSchema: options.jsonSchema }),
  });

/** @internal Creates a frozen `SchemaAdapter` with an optional non-enumerable `FAST_SCHEMA_CHECK` hook. */
export function createFastSchemaAdapter<T>(
  validate: SchemaAdapter<T>["validate"],
  options: {
    readonly jsonSchema?: JsonSchema;
    readonly fastCheck?: (value: unknown) => boolean;
  } = {},
): SchemaAdapter<T> {
  const adapter: SchemaAdapter<T> = {
    "~sunx.schema": "adapter" as const,
    validate,
    ...(options.jsonSchema === undefined ? {} : { jsonSchema: options.jsonSchema }),
  };
  if (options.fastCheck !== undefined) {
    Object.defineProperty(adapter, FAST_SCHEMA_CHECK, {
      enumerable: false,
      value: options.fastCheck,
    });
  }
  return Object.freeze(adapter);
}

/**
 * Validates route schema declarations eagerly at boot time so malformed options, status codes,
 * timeouts, response modes, or multipart limits fail fast before serving traffic.
 */
export function assertRouteSchemas(schemas: RouteSchemas | undefined): void {
  if (schemas === undefined) return;
  if (!schemas || typeof schemas !== "object" || isArray(schemas)) {
    throw new HttpDefinitionError("Route schemas must be an object.");
  }
  if ("schema" in schemas) {
    throw new HttpDefinitionError(
      'Pass route schemas directly as the second decorator argument, e.g. @Get("/:id", { params: UserId }), not { schema: { ... } }.',
    );
  }
  for (const key of Object.keys(schemas)) {
    if (!ROUTE_OPTIONS.has(key)) throw new HttpDefinitionError(`Unknown route option "${key}".`);
  }
  if (schemas.path !== undefined && !isString(schemas.path)) {
    throw new HttpDefinitionError("Route schemas.path must be a string.");
  }
  for (const s of SOURCES) {
    if (schemas[s] !== undefined && !isStandardSchema(schemas[s]) && !isSchemaAdapter(schemas[s])) {
      throw new HttpDefinitionError(
        `Route input "${s}" must be a Standard Schema v1 compatible schema or a @sunxjs/http SchemaAdapter.`,
      );
    }
  }
  if (schemas.response !== undefined) {
    if (isStandardSchema(schemas.response) || isSchemaAdapter(schemas.response)) {
      // valid single response schema
    } else if (
      schemas.response &&
      typeof schemas.response === "object" &&
      !isArray(schemas.response)
    ) {
      for (const [k, v] of Object.entries(schemas.response)) {
        if (!/^[1-5]\d\d$/.test(k) || (!isStandardSchema(v) && !isSchemaAdapter(v))) {
          throw new HttpDefinitionError(
            `Route response schema entry "${k}" must map an HTTP status code (100-599) to a Standard Schema v1 or SchemaAdapter.`,
          );
        }
      }
    } else {
      throw new HttpDefinitionError(
        "Route response schema must be a Standard Schema v1, SchemaAdapter, or status-code map.",
      );
    }
  }
  if (
    schemas.responseMode !== undefined &&
    schemas.responseMode !== "strip" &&
    schemas.responseMode !== "validate" &&
    schemas.responseMode !== "none"
  ) {
    throw new HttpDefinitionError('Route responseMode must be "strip", "validate", or "none".');
  }
  if (
    schemas.status !== undefined &&
    (!Number.isInteger(schemas.status) || schemas.status < 200 || schemas.status > 599)
  ) {
    throw new HttpDefinitionError("Route status must be an integer between 200 and 599.");
  }
  if (schemas.timeout !== undefined && (!Number.isFinite(schemas.timeout) || schemas.timeout < 0)) {
    throw new HttpDefinitionError("Route timeout must be a non-negative finite number.");
  }
  if (schemas.static !== undefined && !isBoolean(schemas.static)) {
    throw new HttpDefinitionError("Route static must be a boolean.");
  }
  if (schemas.preserveRawBody !== undefined && !isBoolean(schemas.preserveRawBody)) {
    throw new HttpDefinitionError("Route preserveRawBody must be a boolean.");
  }
  const lim = schemas.limits;
  if (lim !== undefined) {
    if (!lim || typeof lim !== "object" || isArray(lim))
      throw new HttpDefinitionError("Route limits must be an object.");
    if (
      lim.maxFileSize !== undefined &&
      (!Number.isInteger(lim.maxFileSize) || lim.maxFileSize <= 0)
    ) {
      throw new HttpDefinitionError("Route limits.maxFileSize must be a positive integer.");
    }
    if (lim.maxFiles !== undefined && (!Number.isInteger(lim.maxFiles) || lim.maxFiles < 0)) {
      throw new HttpDefinitionError("Route limits.maxFiles must be a non-negative integer.");
    }
    if (
      lim.allowedMimeTypes !== undefined &&
      (!isArray(lim.allowedMimeTypes) ||
        lim.allowedMimeTypes.some((x) => !isString(x) || !x.trim()))
    ) {
      throw new HttpDefinitionError(
        "Route limits.allowedMimeTypes must be an array of non-empty MIME type strings.",
      );
    }
  }
}

/**
 * Registers an external JSON Schema converter keyed by `~standard.vendor` (e.g. Valibot / ArkType).
 * Returns an idempotent unregister function that only removes the entry if it still matches.
 */
export function registerJsonSchemaConverter(
  vendor: string,
  converter: JsonSchemaConverterFn,
): () => void {
  if (!isString(vendor) || !vendor.trim()) {
    throw new HttpDefinitionError("JSON Schema converter vendor must be a non-empty string.");
  }
  if (!isFunc(converter)) {
    throw new HttpDefinitionError("JSON Schema converter must be a function.");
  }
  const key = vendor.trim();
  vendorJsonSchemaConverters.set(key, converter);
  return () => {
    if (vendorJsonSchemaConverters.get(key) === converter) {
      vendorJsonSchemaConverters.delete(key);
    }
  };
}

/**
 * Extracts a JSON Schema from an `HttpSchema` using the priority chain:
 * `SchemaAdapter.jsonSchema` -> `~standard.jsonSchema` (`output` prefers `conv.output`) ->
 * registered vendor converter -> native `.toJSONSchema()`.
 */
export function extractJsonSchema(
  schema: HttpSchema | undefined,
  target: "input" | "output" = "input",
): JsonSchema | undefined {
  if (schema === undefined) return undefined;
  if (isSchemaAdapter(schema)) return schema.jsonSchema;
  if (!isStandardSchema(schema)) return undefined;
  const std = schema["~standard"];
  const conv = (std as { jsonSchema?: unknown }).jsonSchema;
  if (conv && typeof conv === "object") {
    const typed = conv as StandardJsonSchemaConverter;
    const fn =
      target === "output"
        ? isFunc(typed.output)
          ? typed.output
          : isFunc(typed.input)
            ? typed.input
            : undefined
        : isFunc(typed.input)
          ? typed.input
          : undefined;
    if (fn !== undefined) {
      try {
        const val = fn({ target: "draft-2020-12" });
        if (isJsonSchemaObject(val)) return val;
      } catch {
        // Fall back to registered vendor converter or native .toJSONSchema()
      }
    }
  }
  const registered = vendorJsonSchemaConverters.get(std.vendor);
  if (registered !== undefined) {
    try {
      const val = registered(schema, target);
      if (isJsonSchemaObject(val)) return val;
    } catch {
      // Fall back to native .toJSONSchema()
    }
  }
  const toJson = (schema as { toJSONSchema?: unknown }).toJSONSchema;
  if (isFunc(toJson)) {
    try {
      const val = (toJson as () => unknown).call(schema);
      if (isJsonSchemaObject(val)) return val;
    } catch {
      // Ignore conversion failures
    }
  }
  return undefined;
}

/** Summarizes which declared input sources expose JSON Schema and which are missing it. */
export function inputJsonSchemaReport(
  schemas: RouteInputSchemas | undefined,
): RouteInputJsonSchemaReport {
  if (!schemas) return { missing: EMPTY_MISSING };
  const out: { params?: JsonSchema; query?: JsonSchema; headers?: JsonSchema; body?: JsonSchema } =
    {};
  const missing: SchemaSource[] = [];
  for (const s of SOURCES) {
    if (schemas[s] === undefined) continue;
    const val = extractJsonSchema(schemas[s], "input");
    if (val === undefined) missing.push(s);
    else out[s] = val;
  }
  return {
    ...(Object.keys(out).length ? { jsonSchemas: Object.freeze(out) } : {}),
    missing: missing.length ? Object.freeze(missing) : EMPTY_MISSING,
  };
}
