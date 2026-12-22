import { isRecord } from "@sunxjs/core/internal";
import type { JsonSchema } from "../types.ts";
import {
  collectRefs,
  componentNameOf,
  COMPONENTS_PREFIX,
  decodePointerToken,
  refTo,
  resolveJsonPointer,
  rewriteRefs,
  type JsonPointerResolution,
} from "./refs.ts";
import type { Warnings } from "./warnings.ts";

/** OpenAPI 3.1/3.2 规范允许的 component key 字符集。 */
const SAFE_NAME = /^[A-Za-z0-9._-]+$/;

/** 支持同时识别 Draft 2020-12 的 `$defs` 与 Draft-07 的 `definitions`。 */
const DEF_PREFIXES = [
  ["$defs", "#/$defs/"],
  ["definitions", "#/definitions/"],
] as const;

type DefKind = (typeof DEF_PREFIXES)[number][0];

interface DefRefTarget {
  readonly kind: DefKind;
  readonly key: string;
  readonly suffix: string;
}

/**
 * 解析指向本地 `$defs` 或 `definitions` 的 `$ref`，支持 URI 百分号解码与子路径指针：
 * - `#/$defs/User` -> `{ kind: "$defs", key: "User", suffix: "" }`
 * - `#/$defs/Bad%20Name/properties/id` -> `{ kind: "$defs", key: "Bad Name", suffix: "/properties/id" }`
 */
const parseDefRef = (ref: string): DefRefTarget | undefined => {
  for (const [kind, prefix] of DEF_PREFIXES) {
    if (!ref.startsWith(prefix)) continue;
    const rest = ref.slice(prefix.length);
    if (rest === "") return undefined;
    const slash = rest.indexOf("/");
    const rawKey = slash === -1 ? rest : rest.slice(0, slash);
    const suffix = slash === -1 ? "" : rest.slice(slash);
    return { kind, key: decodePointerToken(rawKey), suffix };
  }
  return undefined;
};

/** 将任意名称清理为合法的 OpenAPI component key，若被改写则记录 warning。 */
const safeName = (raw: string, warnings: Warnings): string => {
  if (SAFE_NAME.test(raw)) return raw;
  const safe = raw.replace(/[^A-Za-z0-9._-]/g, "_") || "Component";
  warnings.add(`Component name "${raw}" is not a valid OpenAPI component key; using "${safe}".`);
  return safe;
};

/** 仅接受符合 component key 规范的简短 `$id`（忽略完整 URI 形式的 `$id`）。 */
const simpleId = (value: unknown): string | undefined =>
  typeof value === "string" && SAFE_NAME.test(value) ? value : undefined;

/**
 * 为对象形态组件补全 `title`，供 Swagger/Scalar 标注嵌套模型；
 * 布尔 JSON Schema（`true` / `false`）保持原值不变，防止语义反转。
 */
export const titledAs = (name: string, schema: JsonSchema): JsonSchema => {
  if (!isRecord(schema)) return schema;
  return schema["title"] === undefined ? { title: name, ...schema } : schema;
};

/** 校验名称是否为合法的 OpenAPI component key。 */
export const isComponentName = (name: string): boolean => SAFE_NAME.test(name);

/**
 * 生成期间的组件 Schema 仓库：
 * - 负责按名称去重并在同名异构时保留首次定义且发出 warning；
 * - 生成末尾配合 `reachableComponents` 裁剪未被文档引用的孤立组件。
 */
export class SchemaStore {
  readonly #schemas = new Map<string, JsonSchema>();
  readonly #names = new Set<string>();
  readonly warnings: Warnings;

  constructor(warnings: Warnings) {
    this.warnings = warnings;
  }

  /** 注册一个命名组件 Schema；同名冲突时保留先到者并记录 warning。 */
  add(name: string, schema: JsonSchema): string {
    const titled = titledAs(name, schema);
    const existing = this.#schemas.get(name);
    if (existing === undefined) {
      this.#schemas.set(name, titled);
      this.#names.add(name);
      return name;
    }
    if (!Bun.deepEquals(existing, titled)) {
      this.warnings.add(
        `Two different schemas are both named "${name}". The first one won. ` +
          "Give one of them a different id or $defs key.",
      );
    }
    return name;
  }

  /** 按组件名读取已注册的 Schema。 */
  get(name: string): JsonSchema | undefined {
    return this.#schemas.get(name);
  }

  /** 删除本生成器创建、但文档根部不可达的组件。 */
  pruneUnreachable(reachable: ReadonlySet<string>): void {
    for (const name of this.#names) {
      if (!reachable.has(name)) {
        this.#schemas.delete(name);
        this.#names.delete(name);
      }
    }
  }

  /** 返回按键名字典序排序的组件快照，保证输出确定性。 */
  snapshot(): Record<string, JsonSchema> {
    return Object.fromEntries(
      [...this.#schemas].sort(([left], [right]) => (left < right ? -1 : left > right ? 1 : 0)),
    );
  }
}

export interface NormalizedSchema {
  /** 实际写入文档的 Schema：组件引用或内联对象。 */
  readonly schema: JsonSchema;
  /** 解析后的根对象，参数展开使用；无法解析时缺省。 */
  readonly root?: JsonSchema;
  /** 参数形态的循环根：无法展开为具名参数。 */
  readonly cyclic?: boolean;
}

export interface NormalizeOptions {
  readonly store: SchemaStore;
  readonly warnings: Warnings;
  /** 匿名自引用根提升为组件或记录诊断信息时使用的兜底名称。 */
  readonly fallbackName: string;
  /** 请求体/响应体为 true（允许提升为组件）；params/query/headers 为 false（需要展开为参数）。 */
  readonly componentize: boolean;
}

/** 解析指向 `SchemaStore` 中组件（及其可选 JSON Pointer 子路径）的 `$ref`。 */
const resolveStoreRef = (ref: string, store: SchemaStore): JsonPointerResolution => {
  const name = componentNameOf(ref);
  if (name === undefined) return { found: false };
  const base = store.get(name);
  if (base === undefined) return { found: false };
  const rest = ref.slice(COMPONENTS_PREFIX.length);
  const slash = rest.indexOf("/");
  if (slash === -1) return { found: true, value: base };
  return resolveJsonPointer(base, `#${rest.slice(slash)}`);
};

/**
 * 检查从 `startValue` 经由 `SchemaStore` 任意跳 `$ref` 是否能回到 `targetComponent` 或 `"#"`，
 * 用于识别 `params`/`query`/`headers` 参数 Schema 上的直接自循环与多跳互循环（如 `A -> B -> A`）。
 */
const isCyclicComponentValue = (
  startValue: unknown,
  targetComponent: string,
  store: SchemaStore,
): boolean => {
  const visited = new Set<string>();
  const stack: unknown[] = [startValue];
  while (stack.length > 0) {
    const current = stack.pop();
    for (const ref of collectRefs(current)) {
      if (ref === "#") return true;
      const next = componentNameOf(ref);
      if (next === undefined) continue;
      if (next === targetComponent) return true;
      if (!visited.has(next)) {
        visited.add(next);
        const schema = store.get(next);
        if (schema !== undefined) stack.push(schema);
      }
    }
  }
  return false;
};

/** 检查非裸 `$ref` 的参数 Schema 是否通过已注册组件间接引用回 `"#"`。 */
const reachesHashThroughStore = (value: unknown, store: SchemaStore): boolean => {
  const visited = new Set<string>();
  const stack: unknown[] = [value];
  while (stack.length > 0) {
    const current = stack.pop();
    for (const ref of collectRefs(current)) {
      if (ref === "#") return true;
      const next = componentNameOf(ref);
      if (next === undefined || visited.has(next)) continue;
      visited.add(next);
      const schema = store.get(next);
      if (schema !== undefined) stack.push(schema);
    }
  }
  return false;
};

/**
 * 归一化一个 JSON Schema：
 * - 根 `$schema`/`$id` 移除；
 * - 同时合并并提升 `$defs` 与 `definitions` 到 `components.schemas`，自动消解清理后重名冲突；
 * - 重写本地 `$ref`（含 URI 编码与子路径指针）以及指向自引用根的 `"#"`；
 * - 单纯的根 `$ref` 按 `componentize` 决定保留引用或解析展开，并识别直接与多跳循环引用。
 *
 * 不解析外部 `$ref`，也不把任意 draft 强转成 2020-12。
 */
export const normalizeSchema = (raw: JsonSchema, options: NormalizeOptions): NormalizedSchema => {
  const { store, warnings, componentize } = options;
  if (!isRecord(raw)) return { schema: raw };

  const defs = isRecord(raw["$defs"]) ? raw["$defs"] : undefined;
  const definitions = isRecord(raw["definitions"]) ? raw["definitions"] : undefined;

  const defsMap = new Map<string, string>();
  const definitionsMap = new Map<string, string>();
  const usedLocalNames = new Set<string>();

  /** 在当前 Schema 作用域内分配唯一安全名；冲突时按 `_2`、`_3` 确定性递增。 */
  const allocateUnique = (base: string): string => {
    if (!usedLocalNames.has(base)) {
      usedLocalNames.add(base);
      return base;
    }
    let suffix = 2;
    while (usedLocalNames.has(`${base}_${suffix}`)) suffix += 1;
    const candidate = `${base}_${suffix}`;
    usedLocalNames.add(candidate);
    return candidate;
  };

  const defEntries: Array<{
    readonly kind: DefKind;
    readonly key: string;
    readonly schema: unknown;
  }> = [];
  if (defs !== undefined) {
    for (const [key, schema] of Object.entries(defs)) {
      defEntries.push({ kind: "$defs", key, schema });
    }
  }
  if (definitions !== undefined) {
    for (const [key, schema] of Object.entries(definitions)) {
      defEntries.push({ kind: "definitions", key, schema });
    }
  }

  // 第一遍先锁定所有本身合法且无冲突的键，避免 `"Bad_Name"` 被 `"Bad Name"` 清理后的结果挤占
  const deferred: typeof defEntries = [];
  for (const entry of defEntries) {
    if (SAFE_NAME.test(entry.key) && !usedLocalNames.has(entry.key)) {
      usedLocalNames.add(entry.key);
      (entry.kind === "$defs" ? defsMap : definitionsMap).set(entry.key, entry.key);
    } else {
      deferred.push(entry);
    }
  }
  // 第二遍为非法键名及 `$defs`/`definitions` 间重名键分配无冲突的安全组件名
  for (const entry of deferred) {
    const valid = SAFE_NAME.test(entry.key);
    const sanitized = valid ? entry.key : entry.key.replace(/[^A-Za-z0-9._-]/g, "_") || "Component";
    const allocated = allocateUnique(sanitized);
    if (!valid) {
      warnings.add(
        `Component name "${entry.key}" is not a valid OpenAPI component key; using "${allocated}".`,
      );
    } else {
      warnings.add(
        `Component name "${entry.key}" appears in both $defs and definitions; using "${allocated}".`,
      );
    }
    (entry.kind === "$defs" ? defsMap : definitionsMap).set(entry.key, allocated);
  }

  const { $defs: _defs, definitions: _definitions, $schema: _schema, $id: _id, ...rest } = raw;

  const rawRef = typeof rest["$ref"] === "string" ? rest["$ref"] : undefined;
  const isBareNonRootRef = rawRef !== undefined && rawRef !== "#" && Object.keys(rest).length === 1;
  const rawDef = isBareNonRootRef ? parseDefRef(rawRef) : undefined;
  const rawBareMapped =
    rawDef !== undefined && rawDef.suffix === ""
      ? (rawDef.kind === "$defs" ? defsMap : definitionsMap).get(rawDef.key)
      : undefined;

  /** 判断根对象直接或经由本地 `$defs`/`definitions` 是否引用了根自身 `"#"`。 */
  const reachesRootHash = (): boolean => {
    const visitedDefs = new Set<string>();
    const stack: unknown[] = [rest];
    while (stack.length > 0) {
      const current = stack.pop();
      for (const ref of collectRefs(current)) {
        if (ref === "#") return true;
        const def = parseDefRef(ref);
        if (def === undefined) continue;
        const visitKey = `${def.kind}\0${def.key}`;
        if (visitedDefs.has(visitKey)) continue;
        visitedDefs.add(visitKey);
        const target = def.kind === "$defs" ? defs?.[def.key] : definitions?.[def.key];
        if (target !== undefined) stack.push(target);
      }
    }
    return false;
  };

  const rootId = simpleId(raw["$id"]);
  const selfReferential = !isBareNonRootRef && reachesRootHash();

  // 在写入 $defs/definitions 之前即确定根组件名，确保 $defs 内部的 "$ref": "#" 也能一并正确重写
  let rootComponent: string | undefined;
  if (componentize) {
    if (rawBareMapped !== undefined) {
      rootComponent = rawBareMapped;
    } else if (!isBareNonRootRef) {
      if (rootId !== undefined) {
        rootComponent = rootId;
      } else if (selfReferential) {
        rootComponent = allocateUnique(safeName(options.fallbackName, warnings));
      }
    }
  }

  const mapRef = (ref: string): string => {
    const def = parseDefRef(ref);
    if (def !== undefined) {
      const mapped = (def.kind === "$defs" ? defsMap : definitionsMap).get(def.key);
      return mapped === undefined ? ref : `${COMPONENTS_PREFIX}${mapped}${def.suffix}`;
    }
    if (ref === "#" && rootComponent !== undefined) {
      return `${COMPONENTS_PREFIX}${rootComponent}`;
    }
    return ref;
  };

  for (const entry of defEntries) {
    const name = (entry.kind === "$defs" ? defsMap : definitionsMap).get(entry.key) as string;
    store.add(name, rewriteRefs(entry.schema, mapRef) as JsonSchema);
  }

  const rewrittenRoot = rewriteRefs(rest, mapRef) as JsonSchema;
  const rootRef = rewrittenRoot["$ref"];
  const isBareComponentRef =
    typeof rootRef === "string" &&
    rootRef.startsWith(COMPONENTS_PREFIX) &&
    Object.keys(rewrittenRoot).length === 1;

  if (isBareComponentRef) {
    const resolvedEntry = resolveStoreRef(rootRef as string, store);
    if (!resolvedEntry.found) {
      warnings.add(
        `${options.fallbackName}: unresolved root $ref "${rootRef as string}"; the schema is documented as-is.`,
      );
      return { schema: rewrittenRoot };
    }
    if (componentize) {
      return {
        schema: rewrittenRoot,
        root: resolvedEntry.value as JsonSchema,
      };
    }

    // 参数展开模式下追踪可能的组件别名链（A -> B -> 对象，含 titledAs 补上的 title）并检测直接/多跳环
    let currentRef = rootRef as string;
    let currentValue = resolvedEntry.value;
    const seenRefs = new Set<string>([currentRef]);
    let cyclic = false;
    while (
      isRecord(currentValue) &&
      typeof currentValue["$ref"] === "string" &&
      currentValue["$ref"].startsWith(COMPONENTS_PREFIX) &&
      Object.keys(currentValue).every((key) => key === "$ref" || key === "title")
    ) {
      const nextRef = currentValue["$ref"] as string;
      if (seenRefs.has(nextRef)) {
        cyclic = true;
        break;
      }
      seenRefs.add(nextRef);
      const nextEntry = resolveStoreRef(nextRef, store);
      if (!nextEntry.found) break;
      currentRef = nextRef;
      currentValue = nextEntry.value;
    }

    if (!cyclic) {
      const baseName = componentNameOf(currentRef);
      if (baseName !== undefined) {
        cyclic = isCyclicComponentValue(currentValue, baseName, store);
      }
    }

    return {
      schema: currentValue as JsonSchema,
      root: currentValue as JsonSchema,
      ...(cyclic ? { cyclic: true } : {}),
    };
  }

  if (componentize && rootComponent !== undefined) {
    store.add(rootComponent, rewrittenRoot);
    const root = store.get(rootComponent);
    return {
      schema: refTo(rootComponent),
      ...(root === undefined ? {} : { root }),
    };
  }

  if (selfReferential || (!componentize && reachesHashThroughStore(rewrittenRoot, store))) {
    return { schema: rewrittenRoot, cyclic: true };
  }

  return { schema: rewrittenRoot, root: rewrittenRoot };
};
