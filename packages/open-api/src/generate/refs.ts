import type { JsonSchema, OpenApiDocument } from "../types.ts";

/** OpenAPI `components.schemas` 的标准 JSON Pointer 前缀。 */
export const COMPONENTS_PREFIX = "#/components/schemas/";

/** JSON Schema / OpenAPI 中承载字面量示例或常量数据的关键字，内部不得被当作 `$ref` 改写或收集。 */
const LITERAL_DATA_KEYS = new Set(["example", "examples", "default", "const", "enum"]);

/** 值为“名称 → Schema 映射表”的关键字；表内键名属于用户字段/定义名，即使名为 `default`/`example` 也须遍历。 */
const SCHEMA_MAP_KEYS = new Set([
  "properties",
  "patternProperties",
  "$defs",
  "definitions",
  "dependentSchemas",
  "schemas",
]);

/** 判断值是否为非 null、非数组的普通对象。 */
export const isPlainObject = (value: unknown): value is Readonly<Record<string, unknown>> =>
  typeof value === "object" && value !== null && !Array.isArray(value);

/** 构造指向指定组件 Schema 的 `$ref` 对象。 */
export const refTo = (name: string): JsonSchema => ({ $ref: `${COMPONENTS_PREFIX}${name}` });

/** 按 RFC 6901 解码单个 URI 片段 JSON Pointer token（先百分号解码，再反转义 `~1`/`~0`）。 */
export const decodePointerToken = (token: string): string => {
  let decoded = token;
  try {
    decoded = decodeURIComponent(token);
  } catch {
    // 遇到非法百分号编码时保留原片段，避免抛出 URIError 中断生成
  }
  return decoded.replace(/~1/g, "/").replace(/~0/g, "~");
};

/**
 * 从 `#/components/schemas/<name>(/...)` 中提取顶层组件名；
 * 支持带子路径指针（如 `#/components/schemas/User/properties/id` -> `"User"`）。
 */
export const componentNameOf = (ref: string): string | undefined => {
  if (!ref.startsWith(COMPONENTS_PREFIX)) return undefined;
  const rest = ref.slice(COMPONENTS_PREFIX.length);
  if (rest === "") return undefined;
  const slash = rest.indexOf("/");
  const rawName = slash === -1 ? rest : rest.slice(0, slash);
  return decodePointerToken(rawName);
};

export type JsonPointerResolution =
  | { readonly found: true; readonly value: unknown }
  | { readonly found: false };

/** 按 RFC 6901 在目标文档/对象上解析以 `#/` 开头的 JSON Pointer（仅检查自有属性，避免原型链污染）。 */
export const resolveJsonPointer = (root: unknown, ref: string): JsonPointerResolution => {
  if (!ref.startsWith("#/")) return { found: false };
  const segments = ref.slice(2).split("/");
  let current: unknown = root;
  for (const segment of segments) {
    const key = decodePointerToken(segment);
    if (Array.isArray(current)) {
      if (!/^(?:0|[1-9]\d*)$/.test(key)) return { found: false };
      const index = Number(key);
      if (index >= current.length) return { found: false };
      current = current[index];
    } else if (isPlainObject(current)) {
      if (!Object.hasOwn(current, key)) return { found: false };
      current = current[key];
    } else {
      return { found: false };
    }
  }
  return { found: true, value: current };
};

const rewriteRefsInner = (
  value: unknown,
  map: (ref: string) => string,
  inSchemaMap: boolean,
  seenSchema: WeakMap<object, unknown>,
  seenMap: WeakMap<object, unknown>,
): unknown => {
  if (Array.isArray(value)) {
    const cached = seenSchema.get(value);
    if (cached !== undefined) return cached;
    const output: unknown[] = [];
    seenSchema.set(value, output);
    for (const entry of value) {
      output.push(rewriteRefsInner(entry, map, false, seenSchema, seenMap));
    }
    return output;
  }
  if (!isPlainObject(value)) return value;

  const memo = inSchemaMap ? seenMap : seenSchema;
  const cached = memo.get(value);
  if (cached !== undefined) return cached;

  const output: Record<string, unknown> = {};
  memo.set(value, output);
  for (const [key, entry] of Object.entries(value)) {
    if (!inSchemaMap) {
      if (key === "$ref" && typeof entry === "string") {
        output[key] = map(entry);
        continue;
      }
      if (LITERAL_DATA_KEYS.has(key)) {
        output[key] = entry;
        continue;
      }
      if (SCHEMA_MAP_KEYS.has(key)) {
        output[key] = rewriteRefsInner(entry, map, true, seenSchema, seenMap);
        continue;
      }
    }
    output[key] = rewriteRefsInner(entry, map, false, seenSchema, seenMap);
  }
  return output;
};

/**
 * 结构性地重写 JSON Schema 中的 `$ref`：
 * - 通过 `WeakMap` 防止手写循环引用对象导致调用栈溢出；
 * - 跳过 `example` / `examples` / `default` / `const` / `enum` 等字面量数据字段，避免破坏示例值。
 */
export const rewriteRefs = (value: unknown, map: (ref: string) => string): unknown =>
  rewriteRefsInner(value, map, false, new WeakMap(), new WeakMap());

const collectRefsInner = (
  value: unknown,
  into: Set<string>,
  inSchemaMap: boolean,
  visitedSchema: WeakSet<object>,
  visitedMap: WeakSet<object>,
): void => {
  if (Array.isArray(value)) {
    if (visitedSchema.has(value)) return;
    visitedSchema.add(value);
    for (const entry of value) {
      collectRefsInner(entry, into, false, visitedSchema, visitedMap);
    }
    return;
  }
  if (!isPlainObject(value)) return;

  const visited = inSchemaMap ? visitedMap : visitedSchema;
  if (visited.has(value)) return;
  visited.add(value);

  for (const [key, entry] of Object.entries(value)) {
    if (!inSchemaMap) {
      if (key === "$ref" && typeof entry === "string") {
        into.add(entry);
        continue;
      }
      if (LITERAL_DATA_KEYS.has(key)) continue;
      if (SCHEMA_MAP_KEYS.has(key)) {
        collectRefsInner(entry, into, true, visitedSchema, visitedMap);
        continue;
      }
    }
    collectRefsInner(entry, into, false, visitedSchema, visitedMap);
  }
};

/**
 * 递归收集对象中所有真正的 `$ref` 字符串：
 * - 使用 `WeakSet` 防止循环引用导致栈溢出；
 * - 忽略字面量数据字段（`example`/`examples`/`default`/`const`/`enum`）。
 */
export const collectRefs = (value: unknown, into = new Set<string>()): Set<string> => {
  collectRefsInner(value, into, false, new WeakSet(), new WeakSet());
  return into;
};

/**
 * 从文档非 components 部分及显式保留的种子组件（如外部贡献 Schema）出发，
 * 沿 `$ref` 传递闭包追踪所有可达组件名（兼容带子路径的 `#/components/schemas/Name/...` 引用）。
 */
export const reachableComponents = (
  document: unknown,
  schemas: Readonly<Record<string, unknown>>,
  retainedSeeds: Iterable<string> = [],
): Set<string> => {
  const { components: _components, ...rest } = document as Record<string, unknown>;
  const reached = new Set<string>();
  const queue: string[] = [];

  const enqueue = (name: string | undefined): void => {
    if (name !== undefined && !reached.has(name)) {
      reached.add(name);
      queue.push(name);
    }
  };

  for (const ref of collectRefs(rest)) enqueue(componentNameOf(ref));
  for (const seed of retainedSeeds) enqueue(seed);

  while (queue.length > 0) {
    const current = queue.pop() as string;
    for (const ref of collectRefs(schemas[current])) {
      enqueue(componentNameOf(ref));
    }
  }

  return reached;
};

/**
 * 收集文档中所有无法解析的 `$ref`（含外部 URL 引用与失效的内部 JSON Pointer）；
 * 合法的子路径指针（如 `#/components/schemas/User/properties/id`）与非 schema 组件指针
 * （如 `#/components/responses/...`）只要在文档中实际存在即不会误报。
 */
export const danglingRefs = (document: OpenApiDocument): readonly string[] => {
  const dangling = new Set<string>();

  for (const ref of collectRefs(document)) {
    if (!resolveJsonPointer(document, ref).found) {
      dangling.add(ref);
    }
  }

  return [...dangling].sort();
};
