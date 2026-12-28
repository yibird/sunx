// @sunxjs/transform-ignore
import {
  isArray,
  isBoolean,
  isFunc,
  isNumber,
  isObject,
  isString,
  isThenableObject,
} from "@sunxjs/core/internal";
import { HttpError } from "../errors/index.ts";
import { isBodylessStatus } from "../routing/response.ts";
import type { HttpContext } from "../types.ts";
import {
  extractJsonSchema,
  isJsonSchemaObject,
  isSchemaAdapter,
  isStandardSchema,
} from "./schema.ts";
import type {
  CompiledResponseProcessor,
  HttpSchema,
  JsonSchema,
  JsonValueEncoder,
  ResponseSchemaMode,
  SchemaAdapter,
  SyncResponseSerializer,
} from "./types.ts";

interface CompiledObjectProp {
  readonly key: string;
  readonly prefixFirst: string;
  readonly prefixNext: string;
  readonly encode: JsonValueEncoder;
}

const IDENT_KEY_RE = /^[A-Za-z_$][A-Za-z0-9_$]*$/;
const UNSAFE_DOT_KEYS = new Set(["__proto__", "constructor", "prototype", "toString", "valueOf"]);
const MAX_JIT_PROPS = 64;

const canUseCodegen = ((): boolean => {
  try {
    return (new Function("return 1") as () => number)() === 1;
  } catch {
    return false;
  }
})();

function propExpr(key: string): string {
  return IDENT_KEY_RE.test(key) && !UNSAFE_DOT_KEYS.has(key)
    ? `obj.${key}`
    : `obj[${JSON.stringify(key)}]`;
}

/**
 * Compiles a flat whitelist object serializer via `new Function` for `3..64` properties.
 * Inlines primitive encoders and uses static property access while preserving exact parity
 * with the loop encoder (missing/`undefined` skipping, `toJSON()`, CSP-safe fallback).
 */
function compileJitObjectEncoder(
  props: readonly CompiledObjectProp[],
): JsonValueEncoder | undefined {
  if (!canUseCodegen || props.length < 3 || props.length > MAX_JIT_PROPS) return undefined;
  try {
    const paramNames: string[] = [
      "unwrapToJson",
      "isArray",
      "strEnc",
      "numEnc",
      "boolEnc",
      "nullEnc",
      "jsonStringify",
    ];
    const paramValues: unknown[] = [
      unwrapToJson,
      isArray,
      encodeJsonString,
      encodeJsonNumber,
      encodeJsonBoolean,
      encodeJsonNull,
      JSON.stringify,
    ];
    const lines: string[] = [
      "return function(raw) {",
      "  const obj = unwrapToJson(raw);",
      '  if (typeof obj !== "object" || obj === null || isArray(obj)) return jsonStringify(obj);',
      '  let out = "";',
    ];
    for (let i = 0; i < props.length; i++) {
      const p = props[i]!;
      const vVar = `v${i}`;
      const eVar = `s${i}`;
      const access = propExpr(p.key);
      const pfLit = JSON.stringify(`{${p.prefixFirst}`);
      const pnLit = JSON.stringify(p.prefixNext);
      lines.push(`  const ${vVar} = ${access};`);
      lines.push(`  if (${vVar} !== undefined) {`);
      const enc = p.encode;
      if (enc === encodeJsonString) {
        lines.push(`    const ${eVar} = strEnc(${vVar});`);
        lines.push(
          `    if (${eVar} !== undefined) out = out.length === 0 ? ${pfLit} + ${eVar} : out + ${pnLit} + ${eVar};`,
        );
      } else if (enc === encodeJsonNumber) {
        lines.push(
          `    const ${eVar} = typeof ${vVar} === "number" ? (Number.isFinite(${vVar}) ? ${vVar} : "null") : numEnc(${vVar});`,
        );
        lines.push(
          `    if (${eVar} !== undefined) out = out.length === 0 ? ${pfLit} + ${eVar} : out + ${pnLit} + ${eVar};`,
        );
      } else if (enc === encodeJsonBoolean) {
        lines.push(
          `    const ${eVar} = typeof ${vVar} === "boolean" ? (${vVar} ? "true" : "false") : boolEnc(${vVar});`,
        );
        lines.push(
          `    if (${eVar} !== undefined) out = out.length === 0 ? ${pfLit} + ${eVar} : out + ${pnLit} + ${eVar};`,
        );
      } else if (enc === encodeJsonNull) {
        lines.push(`    const ${eVar} = ${vVar} === null ? "null" : nullEnc(${vVar});`);
        lines.push(
          `    if (${eVar} !== undefined) out = out.length === 0 ? ${pfLit} + ${eVar} : out + ${pnLit} + ${eVar};`,
        );
      } else if (enc === encodeFallback) {
        lines.push(`    const ${eVar} = jsonStringify(${vVar});`);
        lines.push(
          `    if (${eVar} !== undefined) out = out.length === 0 ? ${pfLit} + ${eVar} : out + ${pnLit} + ${eVar};`,
        );
      } else {
        const fnParam = `f${paramNames.length}`;
        paramNames.push(fnParam);
        paramValues.push(enc);
        lines.push(`    const ${eVar} = ${fnParam}(${vVar});`);
        lines.push(
          `    if (${eVar} !== undefined) out = out.length === 0 ? ${pfLit} + ${eVar} : out + ${pnLit} + ${eVar};`,
        );
      }
      lines.push("  }");
    }
    lines.push('  return out.length === 0 ? "{}" : out + "}";');
    lines.push("};");
    const factory = new Function(...paramNames, lines.join("\n")) as (
      ...args: unknown[]
    ) => JsonValueEncoder;
    return factory(...paramValues);
  } catch {
    return undefined;
  }
}

/** Invokes `.toJSON()` on objects that define it, matching `JSON.stringify` semantics. */
function unwrapToJson(raw: unknown): unknown {
  if (isObject(raw)) {
    const toJson = (raw as { toJSON?: unknown }).toJSON;
    if (isFunc(toJson)) return (toJson as () => unknown).call(raw);
  }
  return raw;
}

/** Fast-quotes plain ASCII strings; falls back to `JSON.stringify` on control chars/quotes/surrogates. */
function encodeJsonString(val: unknown): string | undefined {
  if (!isString(val)) return JSON.stringify(val);
  const len = val.length;
  // A second JS scan costs more than native escaping for longer strings.
  if (len >= 32) return JSON.stringify(val);
  for (let i = 0; i < len; i++) {
    const c = val.charCodeAt(i);
    if (c < 32 || c === 34 || c === 92 || (c >= 0xd800 && c <= 0xdfff)) {
      return JSON.stringify(val);
    }
  }
  return `"${val}"`;
}

function encodeJsonNumber(val: unknown): string | undefined {
  if (isNumber(val)) return Number.isFinite(val) ? String(val) : "null";
  return JSON.stringify(val);
}

function encodeJsonBoolean(val: unknown): string | undefined {
  if (isBoolean(val)) return val ? "true" : "false";
  return JSON.stringify(val);
}

function encodeJsonNull(val: unknown): string | undefined {
  return val === null ? "null" : JSON.stringify(val);
}

const encodeFallback: JsonValueEncoder = (val) => JSON.stringify(val);

function resolveLocalRef(ref: string, root: JsonSchema): JsonSchema | undefined {
  let prefix: string;
  if (ref.startsWith("#/$defs/")) prefix = "#/$defs/";
  else if (ref.startsWith("#/definitions/")) prefix = "#/definitions/";
  else return undefined;
  const containerKey = prefix === "#/$defs/" ? "$defs" : "definitions";
  const defs = root[containerKey];
  if (!isJsonSchemaObject(defs)) return undefined;
  const key = decodeURIComponent(ref.slice(prefix.length));
  if (key.includes("/")) return undefined;
  const target = defs[key];
  return isJsonSchemaObject(target) ? target : undefined;
}

function isNullBranch(branch: JsonSchema): boolean {
  return branch.type === "null" || ("const" in branch && branch.const === null);
}

function isObjectBranch(branch: JsonSchema): boolean {
  return (
    branch.type === "object" || (branch.type === undefined && isJsonSchemaObject(branch.properties))
  );
}

function compileObjectProperties(
  propsObj: JsonSchema,
  root: JsonSchema,
  depth: number,
  seenRefs: ReadonlySet<string>,
): readonly CompiledObjectProp[] {
  const keys = Object.keys(propsObj);
  const compiled: CompiledObjectProp[] = [];
  for (let i = 0; i < keys.length; i++) {
    const key = keys[i]!;
    const sub = propsObj[key];
    const prefixFirst = `${JSON.stringify(key)}:`;
    compiled.push({
      key,
      prefixFirst,
      prefixNext: `,${prefixFirst}`,
      encode: isJsonSchemaObject(sub)
        ? compileValueEncoder(sub, root, depth + 1, seenRefs)
        : encodeFallback,
    });
  }
  return compiled;
}

/**
 * Compiles `anyOf` / `oneOf` unions:
 * - Nullable single branch unwraps directly.
 * - Object unions with literal `const` / single-value `enum` discriminators dispatch per branch.
 * - Otherwise projects the merged property whitelist so undeclared fields are still stripped.
 */
function compileUnionEncoder(
  rawBranches: readonly unknown[],
  root: JsonSchema,
  depth: number,
  seenRefs: ReadonlySet<string>,
): JsonValueEncoder {
  let allowsNull = false;
  const nonNull: JsonSchema[] = [];
  for (let i = 0; i < rawBranches.length; i++) {
    const rawBranch = rawBranches[i];
    if (!isJsonSchemaObject(rawBranch)) return encodeFallback;
    let b: JsonSchema = rawBranch;
    if (isString(b.$ref)) {
      if (seenRefs.has(b.$ref)) return encodeFallback;
      const resolved = resolveLocalRef(b.$ref, root);
      if (!resolved) return encodeFallback;
      b = resolved;
    }
    if (isNullBranch(b)) allowsNull = true;
    else nonNull.push(b);
  }
  if (nonNull.length === 0) return allowsNull ? encodeJsonNull : encodeFallback;
  if (nonNull.length === 1) {
    const inner = compileValueEncoder(nonNull[0]!, root, depth + 1, seenRefs);
    return allowsNull ? (val) => (val === null ? "null" : inner(val)) : inner;
  }
  // Primitive-only unions have no extra properties to strip.
  const allPrimitive = nonNull.every(
    (b) =>
      (b.type === "string" ||
        b.type === "number" ||
        b.type === "integer" ||
        b.type === "boolean") &&
      b.properties === undefined,
  );
  if (allPrimitive) return encodeFallback;

  if (nonNull.every((b) => isObjectBranch(b) && isJsonSchemaObject(b.properties))) {
    const discriminated: Array<{
      readonly checks: readonly { readonly key: string; readonly expected: unknown }[];
      readonly encode: JsonValueEncoder;
    }> = [];
    let canDiscriminate = true;
    for (let i = 0; i < nonNull.length; i++) {
      const b = nonNull[i]!;
      const props = b.properties as JsonSchema;
      const checks: { readonly key: string; readonly expected: unknown }[] = [];
      for (const k of Object.keys(props)) {
        const ps = props[k];
        if (isJsonSchemaObject(ps)) {
          if ("const" in ps && ps.const !== undefined) {
            checks.push({ key: k, expected: ps.const });
          } else if (isArray(ps.enum) && ps.enum.length === 1) {
            checks.push({ key: k, expected: ps.enum[0] });
          }
        }
      }
      if (checks.length === 0) {
        canDiscriminate = false;
        break;
      }
      discriminated.push({
        checks,
        encode: compileValueEncoder(b, root, depth + 1, seenRefs),
      });
    }

    const mergedProps: Record<string, unknown> = {};
    let allowAdditional = false;
    for (let i = 0; i < nonNull.length; i++) {
      const b = nonNull[i]!;
      if (b.additionalProperties === true || isJsonSchemaObject(b.additionalProperties)) {
        allowAdditional = true;
      }
      const props = b.properties as JsonSchema;
      for (const k of Object.keys(props)) {
        if (!(k in mergedProps)) mergedProps[k] = props[k];
        else if (mergedProps[k] !== props[k]) mergedProps[k] = {};
      }
    }
    const mergedFallback = compileValueEncoder(
      {
        type: "object",
        properties: mergedProps,
        additionalProperties: allowAdditional,
      },
      root,
      depth + 1,
      seenRefs,
    );

    if (canDiscriminate) {
      const branchCount = discriminated.length;
      return (raw: unknown): string | undefined => {
        if (allowsNull && raw === null) return "null";
        const obj = unwrapToJson(raw);
        if (typeof obj !== "object" || obj === null || isArray(obj)) {
          return JSON.stringify(obj);
        }
        const rec = obj as Record<string, unknown>;
        for (let i = 0; i < branchCount; i++) {
          const entry = discriminated[i]!;
          let matched = true;
          for (let j = 0; j < entry.checks.length; j++) {
            const c = entry.checks[j]!;
            if (rec[c.key] !== c.expected) {
              matched = false;
              break;
            }
          }
          if (matched) return entry.encode(rec);
        }
        return mergedFallback(rec);
      };
    }
    return allowsNull ? (val) => (val === null ? "null" : mergedFallback(val)) : mergedFallback;
  }

  return encodeFallback;
}

/**
 * Recursively compiles a JSON Schema node into a specialized single-pass JSON encoder.
 * Guards against cyclic `$ref` chains and caps recursion depth at 32.
 */
function compileValueEncoder(
  schema: JsonSchema,
  root: JsonSchema,
  depth: number,
  seenRefs: ReadonlySet<string>,
): JsonValueEncoder {
  if (depth > 32) return encodeFallback;
  if (isString(schema.$ref)) {
    const ref = schema.$ref;
    if (seenRefs.has(ref)) return encodeFallback;
    const target = resolveLocalRef(ref, root);
    if (!target) return encodeFallback;
    const nextSeen = new Set(seenRefs);
    nextSeen.add(ref);
    return compileValueEncoder(target, root, depth + 1, nextSeen);
  }
  if (
    schema.not !== undefined ||
    schema.if !== undefined ||
    schema.patternProperties !== undefined
  ) {
    return encodeFallback;
  }
  if (isArray(schema.allOf)) {
    const mergedProps: Record<string, unknown> = {};
    let allObjects = schema.allOf.length > 0;
    let allowAdditional = false;
    for (let i = 0; i < schema.allOf.length; i++) {
      let sub = schema.allOf[i];
      if (isJsonSchemaObject(sub) && isString(sub.$ref) && !seenRefs.has(sub.$ref)) {
        sub = resolveLocalRef(sub.$ref, root);
      }
      if (!isJsonSchemaObject(sub) || !isObjectBranch(sub) || !isJsonSchemaObject(sub.properties)) {
        allObjects = false;
        break;
      }
      if (sub.additionalProperties === true || isJsonSchemaObject(sub.additionalProperties)) {
        allowAdditional = true;
      }
      for (const k of Object.keys(sub.properties)) {
        mergedProps[k] = sub.properties[k];
      }
    }
    if (!allObjects) return encodeFallback;
    return compileValueEncoder(
      {
        type: "object",
        properties: mergedProps,
        additionalProperties: allowAdditional,
      },
      root,
      depth + 1,
      seenRefs,
    );
  }
  if (isArray(schema.anyOf)) {
    return compileUnionEncoder(schema.anyOf, root, depth, seenRefs);
  }
  if (isArray(schema.oneOf)) {
    return compileUnionEncoder(schema.oneOf, root, depth, seenRefs);
  }

  const rawType = schema.type;
  if (isArray(rawType)) {
    let hasNull = false;
    const others: unknown[] = [];
    for (let i = 0; i < rawType.length; i++) {
      if (rawType[i] === "null") hasNull = true;
      else others.push(rawType[i]);
    }
    if (others.length === 0) return hasNull ? encodeJsonNull : encodeFallback;
    if (others.length === 1 && isString(others[0])) {
      const inner = compileValueEncoder({ ...schema, type: others[0] }, root, depth + 1, seenRefs);
      return hasNull ? (val) => (val === null ? "null" : inner(val)) : inner;
    }
    return encodeFallback;
  }

  if (rawType === "string") return encodeJsonString;
  if (rawType === "number" || rawType === "integer") return encodeJsonNumber;
  if (rawType === "boolean") return encodeJsonBoolean;
  if (rawType === "null") return encodeJsonNull;

  if (rawType === "array") {
    if (isJsonSchemaObject(schema.items) && schema.prefixItems === undefined) {
      const encodeItem = compileValueEncoder(schema.items, root, depth + 1, seenRefs);
      return (raw: unknown): string | undefined => {
        const val = unwrapToJson(raw);
        if (!isArray(val)) return JSON.stringify(val);
        const len = val.length;
        if (len === 0) return "[]";
        let out = "[";
        for (let i = 0; i < len; i++) {
          const enc = encodeItem(val[i]);
          if (i > 0) out += ",";
          out += enc === undefined ? "null" : enc;
        }
        return `${out}]`;
      };
    }
    return encodeFallback;
  }

  if (rawType === "object" || (rawType === undefined && isJsonSchemaObject(schema.properties))) {
    const propsObj = isJsonSchemaObject(schema.properties) ? schema.properties : undefined;
    const addl = schema.additionalProperties;

    // Whitelist object projector: strips undeclared fields in one pass with zero intermediate object.
    // Unrolls 1- and 2-property objects to avoid loop/branch overhead on common REST responses.
    if (propsObj !== undefined && (addl === undefined || addl === false)) {
      const props = compileObjectProperties(propsObj, root, depth, seenRefs);
      const count = props.length;
      if (count === 0) {
        return (raw: unknown): string | undefined => {
          const obj = unwrapToJson(raw);
          if (typeof obj !== "object" || obj === null || isArray(obj)) {
            return JSON.stringify(obj);
          }
          return "{}";
        };
      }
      if (count === 1) {
        const p0 = props[0]!;
        const k0 = p0.key;
        const enc0 = p0.encode;
        const pf0 = `{${p0.prefixFirst}`;
        return (raw: unknown): string | undefined => {
          const obj = unwrapToJson(raw);
          if (typeof obj !== "object" || obj === null || isArray(obj)) {
            return JSON.stringify(obj);
          }
          const v0 = (obj as Record<string, unknown>)[k0];
          if (v0 === undefined) return "{}";
          const e0 = enc0(v0);
          return e0 === undefined ? "{}" : `${pf0}${e0}}`;
        };
      }
      if (count === 2) {
        const p0 = props[0]!;
        const p1 = props[1]!;
        const k0 = p0.key;
        const k1 = p1.key;
        const enc0 = p0.encode;
        const enc1 = p1.encode;
        const pf0 = `{${p0.prefixFirst}`;
        const pf1Only = `{${p1.prefixFirst}`;
        const pn1 = p1.prefixNext;
        return (raw: unknown): string | undefined => {
          const obj = unwrapToJson(raw);
          if (typeof obj !== "object" || obj === null || isArray(obj)) {
            return JSON.stringify(obj);
          }
          const rec = obj as Record<string, unknown>;
          const v0 = rec[k0];
          const e0 = v0 === undefined ? undefined : enc0(v0);
          const v1 = rec[k1];
          const e1 = v1 === undefined ? undefined : enc1(v1);
          if (e0 !== undefined) {
            return e1 !== undefined ? `${pf0}${e0}${pn1}${e1}}` : `${pf0}${e0}}`;
          }
          return e1 !== undefined ? `${pf1Only}${e1}}` : "{}";
        };
      }
      const jit = compileJitObjectEncoder(props);
      if (jit !== undefined) return jit;
      return (raw: unknown): string | undefined => {
        const obj = unwrapToJson(raw);
        if (typeof obj !== "object" || obj === null || isArray(obj)) {
          return JSON.stringify(obj);
        }
        const rec = obj as Record<string, unknown>;
        let out = "";
        for (let i = 0; i < count; i++) {
          const p = props[i]!;
          const v = rec[p.key];
          if (v === undefined) continue;
          const enc = p.encode(v);
          if (enc === undefined) continue;
          out = out.length === 0 ? `{${p.prefixFirst}${enc}` : `${out}${p.prefixNext}${enc}`;
        }
        return out.length === 0 ? "{}" : `${out}}`;
      };
    }

    // Object with typed or boolean `additionalProperties = true`
    if (addl === true || isJsonSchemaObject(addl)) {
      const encodeExtra = isJsonSchemaObject(addl)
        ? compileValueEncoder(addl, root, depth + 1, seenRefs)
        : encodeFallback;
      const props =
        propsObj !== undefined ? compileObjectProperties(propsObj, root, depth, seenRefs) : [];
      const count = props.length;
      const known = count > 0 ? new Set(props.map((p) => p.key)) : undefined;
      if (count === 0 && !isJsonSchemaObject(addl)) return encodeFallback;
      return (raw: unknown): string | undefined => {
        const obj = unwrapToJson(raw);
        if (typeof obj !== "object" || obj === null || isArray(obj)) {
          return JSON.stringify(obj);
        }
        const rec = obj as Record<string, unknown>;
        let out = "{";
        let first = true;
        for (let i = 0; i < count; i++) {
          const p = props[i]!;
          const v = rec[p.key];
          if (v === undefined) continue;
          const enc = p.encode(v);
          if (enc === undefined) continue;
          if (first) {
            out += p.prefixFirst + enc;
            first = false;
          } else {
            out += p.prefixNext + enc;
          }
        }
        const keys = Object.keys(rec);
        for (let i = 0; i < keys.length; i++) {
          const k = keys[i]!;
          if (known !== undefined && known.has(k)) continue;
          const v = rec[k];
          if (v === undefined) continue;
          const enc = encodeExtra(v);
          if (enc === undefined) continue;
          const prefix = `${JSON.stringify(k)}:`;
          if (first) {
            out += prefix + enc;
            first = false;
          } else {
            out += `,${prefix}${enc}`;
          }
        }
        return `${out}}`;
      };
    }

    return encodeFallback;
  }

  return encodeFallback;
}

/** Compiles a standalone JSON Schema whitelist serializer for a response payload. */
export function compileJsonSchemaSerializer(jsonSchema: JsonSchema): JsonValueEncoder {
  return compileValueEncoder(jsonSchema, jsonSchema, 0, new Set());
}

function compileResponseValidatorFn(
  schema: HttpSchema,
): (value: unknown, ctx: HttpContext) => unknown {
  if (isStandardSchema(schema)) {
    const props = schema["~standard"];
    const fn = props.validate;
    return (value) => fn.call(props, value);
  }
  const adapter = schema as SchemaAdapter;
  const fn = adapter.validate;
  return (value, ctx) =>
    fn.call(adapter, value, { source: "response", request: ctx.request, route: ctx.route });
}

function unwrapValidatedResponse(res: unknown): unknown {
  if (!res || typeof res !== "object") {
    throw new HttpError(500, 'Schema adapter for "response" returned an invalid result.', {
      expose: false,
    });
  }
  if ("issues" in res && res.issues !== undefined) {
    throw new HttpError(500, "Response validation failed.", { expose: false });
  }
  if (!("value" in res)) {
    throw new HttpError(500, 'Schema adapter for "response" returned an invalid result.', {
      expose: false,
    });
  }
  return res.value;
}

interface CompiledStatusEntry {
  readonly encode: JsonValueEncoder;
  readonly validate: ((value: unknown, ctx: HttpContext) => unknown) | undefined;
}

/**
 * Compiles per-status response handling according to `ResponseSchemaMode`:
 * - `"none"` / SSE: returns `undefined` (zero runtime cost).
 * - `"strip"` (with JSON Schema): returns a synchronous `syncSerializer` that stays on Tier 1/2.
 * - `"validate"` (or missing JSON Schema): returns `processAndSerialize` enforcing 500 on failure.
 */
export function compileResponseProcessor(
  responseSpec: HttpSchema | Readonly<Record<number, HttpSchema>> | undefined,
  mode: ResponseSchemaMode,
  explicitStatus: number | undefined,
  defaultStatus: number,
  sse: boolean,
): CompiledResponseProcessor | undefined {
  if (responseSpec === undefined || mode === "none" || sse) return undefined;

  const entries = new Map<number, CompiledStatusEntry>();
  let needsRuntimeValidation = false;
  let usesContext = false;

  const registerStatus = (status: number, schema: HttpSchema): void => {
    if (isBodylessStatus(status)) return;
    const jsonSchema = extractJsonSchema(schema, "output");
    const encode =
      jsonSchema !== undefined ? compileJsonSchemaSerializer(jsonSchema) : encodeFallback;
    const shouldValidate = mode === "validate" || jsonSchema === undefined;
    if (shouldValidate) {
      needsRuntimeValidation = true;
      if (!isStandardSchema(schema)) usesContext = true;
    }
    entries.set(status, {
      encode,
      validate: shouldValidate ? compileResponseValidatorFn(schema) : undefined,
    });
  };

  if (isStandardSchema(responseSpec) || isSchemaAdapter(responseSpec)) {
    const targetStatus = explicitStatus ?? defaultStatus;
    if (targetStatus >= 200) {
      registerStatus(targetStatus, responseSpec);
    }
  } else {
    for (const [rawStatus, schema] of Object.entries(responseSpec)) {
      if (!/^[1-5]\d\d$/.test(rawStatus) || !schema) continue;
      registerStatus(Number(rawStatus), schema);
    }
  }

  if (entries.size === 0) return undefined;

  // Single-status fast path: avoid `Map.get()` on every response for the 99% case.
  let singleStatus = -1;
  let singleEntry: CompiledStatusEntry | undefined;
  if (entries.size === 1) {
    const first = entries.entries().next().value!;
    singleStatus = first[0];
    singleEntry = first[1];
  }

  if (!needsRuntimeValidation) {
    const syncSerializer: SyncResponseSerializer =
      singleEntry !== undefined
        ? (value, status) => (status === singleStatus ? singleEntry.encode(value) : null)
        : (value, status) => {
            const entry = entries.get(status);
            return entry === undefined ? null : entry.encode(value);
          };
    return { syncSerializer, processAndSerialize: undefined };
  }

  const lookup =
    singleEntry !== undefined
      ? (status: number): CompiledStatusEntry | undefined =>
          status === singleStatus ? singleEntry : undefined
      : (status: number): CompiledStatusEntry | undefined => entries.get(status);

  const settleValidatedResponse = (
    res: PromiseLike<unknown>,
    entry: CompiledStatusEntry,
  ): Promise<string | undefined> =>
    Promise.resolve(res).then((resolved) => entry.encode(unwrapValidatedResponse(resolved)));

  const processAndSerialize = (
    value: unknown,
    status: number,
    ctx: HttpContext,
  ): string | undefined | null | Promise<string | undefined | null> => {
    const entry = lookup(status);
    if (entry === undefined) return null;
    const validateFn = entry.validate;
    if (validateFn === undefined) return entry.encode(value);
    const res = validateFn(value, ctx);
    if (isThenableObject(res)) return settleValidatedResponse(res, entry);
    return entry.encode(unwrapValidatedResponse(res));
  };

  return { syncSerializer: undefined, usesContext, processAndSerialize };
}
