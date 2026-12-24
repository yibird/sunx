import type { StorageListOptions, StorageListResult, StorageObjectMetadata } from "./contracts.ts";
import { StorageConfigurationError } from "./errors.ts";
import { freezeMetadata } from "./data.ts";
import { isString } from "@sunxjs/core/internal";

/** 默认单页列举上限（与 S3 ListObjectsV2 一致）。 */
export const DEFAULT_LIST_LIMIT = 1000;

const CURSOR_PREFIX = "v1:";

interface NormalizedListParams {
  readonly prefix: string;
  readonly delimiter: string;
  readonly limit: number;
  readonly cursor: string | undefined;
}

/** 校验并规范化列举参数。 */
export function normalizeListParams(options?: StorageListOptions): NormalizedListParams {
  const prefix = options?.prefix ?? "";
  if (!isString(prefix)) {
    throw new StorageConfigurationError("Storage list prefix must be a string.");
  }

  const delimiter = options?.delimiter ?? "";
  if (!isString(delimiter)) {
    throw new StorageConfigurationError("Storage list delimiter must be a string.");
  }

  const limit = options?.limit ?? DEFAULT_LIST_LIMIT;
  if (!Number.isInteger(limit) || limit <= 0) {
    throw new StorageConfigurationError("Storage list limit must be a positive integer.");
  }

  const cursor = options?.cursor;
  if (cursor !== undefined && (!isString(cursor) || cursor.length === 0)) {
    throw new StorageConfigurationError("Storage list cursor must be a non-empty string.");
  }

  return { prefix, delimiter, limit, cursor };
}

/** 将排序键编码为版本化分页游标（供内存与本地驱动共享）。 */
export function encodeStorageCursor(sortKey: string): string {
  return `${CURSOR_PREFIX}${Buffer.from(sortKey, "utf8").toString("base64url")}`;
}

/** 校验并解码版本化分页游标。 */
export function decodeStorageCursor(cursor: string): string {
  if (!cursor.startsWith(CURSOR_PREFIX)) {
    throw new StorageConfigurationError("Invalid storage list cursor.");
  }
  const encoded = cursor.slice(CURSOR_PREFIX.length);
  return Buffer.from(encoded, "base64url").toString("utf8");
}

/** 严格按 UTF-16 码元字典序比较键名（与 S3 ListObjectsV2 排序一致）。 */
export function compareStorageKeys(a: string, b: string): number {
  return a < b ? -1 : a > b ? 1 : 0;
}

type ListEntry =
  | { readonly kind: "object"; readonly sortKey: string; readonly metadata: StorageObjectMetadata }
  | { readonly kind: "prefix"; readonly sortKey: string };

/**
 * 对对象元数据集合执行与 S3 `ListObjectsV2` 对齐的 `prefix` / `delimiter` / `limit` / `cursor` 分页。
 * 供 `MemoryStorageDriver` 与 `LocalStorageDriver` 共享，确保跨驱动行为完全一致。
 */
export function paginateStorageList(
  entries: Iterable<StorageObjectMetadata>,
  options?: StorageListOptions,
): StorageListResult {
  const { prefix, delimiter, limit, cursor } = normalizeListParams(options);
  const after = cursor === undefined ? undefined : decodeStorageCursor(cursor);

  const items: ListEntry[] = [];
  const seenPrefixes = new Set<string>();

  for (const metadata of entries) {
    if (prefix.length > 0 && !metadata.key.startsWith(prefix)) continue;

    if (delimiter.length > 0) {
      const rest = metadata.key.slice(prefix.length);
      const delimiterIndex = rest.indexOf(delimiter);
      if (delimiterIndex !== -1) {
        const commonPrefix = prefix + rest.slice(0, delimiterIndex + delimiter.length);
        if (!seenPrefixes.has(commonPrefix)) {
          seenPrefixes.add(commonPrefix);
          items.push({ kind: "prefix", sortKey: commonPrefix });
        }
        continue;
      }
    }

    items.push({ kind: "object", sortKey: metadata.key, metadata });
  }

  items.sort((a, b) => compareStorageKeys(a.sortKey, b.sortKey));

  const remaining = after === undefined ? items : items.filter((item) => item.sortKey > after);

  const truncated = remaining.length > limit;
  const page = truncated ? remaining.slice(0, limit) : remaining;
  const nextCursor =
    truncated && page.length > 0 ? encodeStorageCursor(page[page.length - 1]!.sortKey) : undefined;

  const objects: StorageObjectMetadata[] = [];
  const prefixes: string[] = [];
  for (const item of page) {
    if (item.kind === "object") objects.push(freezeMetadata(item.metadata));
    else prefixes.push(item.sortKey);
  }

  return Object.freeze({
    objects: Object.freeze(objects),
    prefixes: Object.freeze(prefixes),
    ...(nextCursor === undefined ? {} : { cursor: nextCursor }),
    truncated,
  });
}
