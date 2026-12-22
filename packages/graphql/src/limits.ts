import { isNonNegativeInteger, isPositiveInteger } from "@sunxjs/core/internal";
import type {
  DocumentNode,
  FieldNode,
  FragmentDefinitionNode,
  SelectionSetNode,
  ValidationContext,
  ValidationRule,
} from "graphql";
import { GraphQLConfigurationError } from "./errors.ts";

const INTROSPECTION_FIELDS = new Set(["__schema", "__type", "__typename"]);
const MAX_CACHED_QUERY_BYTES = 8 * 1024; // 8 KB

/**
 * 校验并创建深度限制规则；每个具名 Fragment 仅计算一次，防止指数级展开 DoS。
 */
export function depthLimit(maxDepth: number, graphql?: typeof import("graphql")): ValidationRule {
  if (!isPositiveInteger(maxDepth)) {
    throw new GraphQLConfigurationError("maxDepth must be a positive integer.");
  }

  return (context: ValidationContext) => {
    const doc = context.getDocument();
    const fragments = new Map<string, FragmentDefinitionNode>();
    for (const def of doc.definitions) {
      if (def.kind === "FragmentDefinition") {
        fragments.set(def.name.value, def);
      }
    }
    const fragmentDepthMemo = new Map<string, number>();
    const visiting = new Set<string>();

    const measureSelectionSet = (selectionSet: SelectionSetNode | undefined): number => {
      if (!selectionSet) return 0;
      let max = 0;
      for (const sel of selectionSet.selections) {
        if (sel.kind === "Field") {
          if (INTROSPECTION_FIELDS.has(sel.name.value)) continue;
          const child = measureSelectionSet(sel.selectionSet);
          const d = 1 + child;
          if (d > max) max = d;
        } else if (sel.kind === "InlineFragment") {
          const d = measureSelectionSet(sel.selectionSet);
          if (d > max) max = d;
        } else if (sel.kind === "FragmentSpread") {
          const name = sel.name.value;
          const memo = fragmentDepthMemo.get(name);
          if (memo !== undefined) {
            if (memo > max) max = memo;
            continue;
          }
          if (visiting.has(name)) continue;
          const frag = fragments.get(name);
          if (!frag) continue;
          visiting.add(name);
          const d = measureSelectionSet(frag.selectionSet);
          visiting.delete(name);
          fragmentDepthMemo.set(name, d);
          if (d > max) max = d;
        }
      }
      return max;
    };

    return {
      OperationDefinition(node) {
        const depth = measureSelectionSet(node.selectionSet);
        if (depth > maxDepth) {
          const ErrorCtor = graphql?.GraphQLError;
          const message = `Operation depth exceeds the limit of ${maxDepth}`;
          if (ErrorCtor) {
            context.reportError(
              new ErrorCtor(message, {
                nodes: node,
                extensions: { code: "QUERY_TOO_DEEP", limit: maxDepth, depth },
              }),
            );
          } else {
            context.reportError(
              Object.assign(new Error(message), {
                nodes: [node],
                extensions: { code: "QUERY_TOO_DEEP", limit: maxDepth, depth },
              }) as any,
            );
          }
        }
      },
    };
  };
}

/**
 * 校验并创建复杂度限制规则；字段成本从 `field.extensions.complexity` 读取（默认 1）。
 * 每个具名 Fragment 仅计算一次。
 */
export function complexityLimit(
  maxComplexity: number,
  graphql?: typeof import("graphql"),
): ValidationRule {
  if (!isPositiveInteger(maxComplexity)) {
    throw new GraphQLConfigurationError("maxComplexity must be a positive integer.");
  }

  return (context: ValidationContext) => {
    const doc = context.getDocument();
    const schema = context.getSchema();
    const fragments = new Map<string, FragmentDefinitionNode>();
    for (const def of doc.definitions) {
      if (def.kind === "FragmentDefinition") {
        fragments.set(def.name.value, def);
      }
    }
    const fragmentCostMemo = new Map<string, number>();
    const visiting = new Set<string>();

    const fieldCost = (parentTypeName: string | undefined, fieldNode: FieldNode): number => {
      if (!parentTypeName) return 1;
      const parentType = schema.getType(parentTypeName);
      if (parentType && "getFields" in parentType && typeof parentType.getFields === "function") {
        const fieldDef = parentType.getFields()[fieldNode.name.value];
        const custom = (fieldDef?.extensions as { complexity?: unknown } | undefined)?.complexity;
        if (typeof custom === "number" && Number.isFinite(custom) && custom >= 0) {
          return custom;
        }
      }
      return 1;
    };

    const unwrapNamedTypeName = (type: unknown): string | undefined => {
      let cur = type as { ofType?: unknown; name?: string } | undefined;
      while (cur && "ofType" in cur && cur.ofType) {
        cur = cur.ofType as { ofType?: unknown; name?: string };
      }
      return typeof cur?.name === "string" ? cur.name : undefined;
    };

    const getChildTypeName = (
      parentTypeName: string | undefined,
      fieldName: string,
    ): string | undefined => {
      if (!parentTypeName) return undefined;
      const parentType = schema.getType(parentTypeName);
      if (parentType && "getFields" in parentType && typeof parentType.getFields === "function") {
        const fieldDef = parentType.getFields()[fieldName];
        if (fieldDef) return unwrapNamedTypeName(fieldDef.type);
      }
      return undefined;
    };

    const measureSelectionSet = (
      selectionSet: SelectionSetNode | undefined,
      parentTypeName: string | undefined,
    ): number => {
      if (!selectionSet) return 0;
      let total = 0;
      for (const sel of selectionSet.selections) {
        if (sel.kind === "Field") {
          if (INTROSPECTION_FIELDS.has(sel.name.value)) continue;
          const own = fieldCost(parentTypeName, sel);
          const childTypeName = getChildTypeName(parentTypeName, sel.name.value);
          total += own + measureSelectionSet(sel.selectionSet, childTypeName);
        } else if (sel.kind === "InlineFragment") {
          const nextType = sel.typeCondition?.name.value ?? parentTypeName;
          total += measureSelectionSet(sel.selectionSet, nextType);
        } else if (sel.kind === "FragmentSpread") {
          const name = sel.name.value;
          const memo = fragmentCostMemo.get(name);
          if (memo !== undefined) {
            total += memo;
            continue;
          }
          if (visiting.has(name)) continue;
          const frag = fragments.get(name);
          if (!frag) continue;
          visiting.add(name);
          const cost = measureSelectionSet(frag.selectionSet, frag.typeCondition.name.value);
          visiting.delete(name);
          fragmentCostMemo.set(name, cost);
          total += cost;
        }
      }
      return total;
    };

    return {
      OperationDefinition(node) {
        const rootType =
          node.operation === "query"
            ? schema.getQueryType()
            : node.operation === "mutation"
              ? schema.getMutationType()
              : schema.getSubscriptionType();
        const complexity = measureSelectionSet(node.selectionSet, rootType?.name);
        if (complexity > maxComplexity) {
          const ErrorCtor = graphql?.GraphQLError;
          const message = `Operation complexity exceeds the limit of ${maxComplexity}`;
          if (ErrorCtor) {
            context.reportError(
              new ErrorCtor(message, {
                nodes: node,
                extensions: { code: "QUERY_TOO_COMPLEX", limit: maxComplexity, complexity },
              }),
            );
          } else {
            context.reportError(
              Object.assign(new Error(message), {
                nodes: [node],
                extensions: { code: "QUERY_TOO_COMPLEX", limit: maxComplexity, complexity },
              }) as any,
            );
          }
        }
      },
    };
  };
}

/**
 * 禁用 `__schema` 与 `__type` 自省查询（生产环境默认启用）。
 */
export function noIntrospection(graphql?: typeof import("graphql")): ValidationRule {
  return (context: ValidationContext) => ({
    Field(node) {
      if (node.name.value === "__schema" || node.name.value === "__type") {
        const ErrorCtor = graphql?.GraphQLError;
        const message = "GraphQL introspection is disabled.";
        if (ErrorCtor) {
          context.reportError(
            new ErrorCtor(message, {
              nodes: node,
              extensions: { code: "INTROSPECTION_DISABLED" },
            }),
          );
        } else {
          context.reportError(
            Object.assign(new Error(message), {
              nodes: [node],
              extensions: { code: "INTROSPECTION_DISABLED" },
            }) as any,
          );
        }
      }
    },
  });
}

/**
 * O(1) Map-based LRU 文档缓存。仅缓存 `<= 8 KB` 的合法已校验文档，防止内存膨胀。
 */
export class DocumentCache {
  readonly #maxSize: number;
  readonly #entries = new Map<string, DocumentNode>();
  #hits = 0;
  #misses = 0;

  constructor(maxSize = 1000) {
    if (!isNonNegativeInteger(maxSize)) {
      throw new GraphQLConfigurationError("documentCacheSize must be a non-negative integer.");
    }
    this.#maxSize = maxSize;
  }

  get(query: string): DocumentNode | undefined {
    if (this.#maxSize === 0 || query.length > MAX_CACHED_QUERY_BYTES) return undefined;
    const hit = this.#entries.get(query);
    if (!hit) {
      this.#misses++;
      return undefined;
    }
    // LRU 刷新
    this.#entries.delete(query);
    this.#entries.set(query, hit);
    this.#hits++;
    return hit;
  }

  set(query: string, doc: DocumentNode): void {
    if (this.#maxSize === 0 || Buffer.byteLength(query, "utf8") > MAX_CACHED_QUERY_BYTES) return;
    if (this.#entries.has(query)) {
      this.#entries.delete(query);
    } else if (this.#entries.size >= this.#maxSize) {
      const oldest = this.#entries.keys().next().value;
      if (oldest !== undefined) this.#entries.delete(oldest);
    }
    this.#entries.set(query, doc);
  }

  clear(): void {
    this.#entries.clear();
  }

  get size(): number {
    return this.#entries.size;
  }

  get stats(): { readonly size: number; readonly hits: number; readonly misses: number } {
    return { size: this.#entries.size, hits: this.#hits, misses: this.#misses };
  }
}

/** 将字节数或尺寸字符串（如 `"1mb"`、`"512kb"`）解析为正整数字节上限。 */
export function parseBodySize(input: number | string | undefined, fallback = 1024 * 1024): number {
  if (input === undefined) return fallback;
  if (typeof input === "number") {
    if (!isPositiveInteger(input)) {
      throw new GraphQLConfigurationError("maxBodySize must be a positive integer.");
    }
    return input;
  }
  const match = /^\s*(\d+(?:\.\d+)?)\s*(b|kb|mb|gb)?\s*$/i.exec(input);
  if (!match) {
    throw new GraphQLConfigurationError(`Invalid maxBodySize value: "${input}".`);
  }
  const num = Number(match[1]);
  const unit = (match[2] ?? "b").toLowerCase();
  const mult = unit === "gb" ? 1024 ** 3 : unit === "mb" ? 1024 ** 2 : unit === "kb" ? 1024 : 1;
  const bytes = Math.floor(num * mult);
  if (!isPositiveInteger(bytes)) {
    throw new GraphQLConfigurationError(`Invalid maxBodySize value: "${input}".`);
  }
  return bytes;
}
