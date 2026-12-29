import path from "node:path";
import { copyFile, mkdir, readFile, rename, rm, stat } from "node:fs/promises";
import type {
  StorageCopyOptions,
  StorageData,
  StorageDriver,
  StorageGetOptions,
  StorageListOptions,
  StorageListResult,
  StorageObjectMetadata,
  StoragePresignOptions,
  StoragePutOptions,
  StorageReadResult,
} from "../../contracts.ts";
import {
  assertValidRange,
  bytesToStream,
  freezeMetadata,
  isReadableStream,
  toUint8Array,
} from "../../data.ts";
import {
  StorageCapabilityError,
  StorageConfigurationError,
  StorageNotFoundError,
} from "../../errors.ts";
import {
  DEFAULT_MAX_KEY_LENGTH,
  inferContentType,
  normalizeStorageKey,
  normalizeStoragePrefix,
} from "../../key.ts";
import { decodeStorageCursor, encodeStorageCursor, normalizeListParams } from "../../list.ts";
import { LocalPaths } from "./resolve.ts";
import { DirectoryListing } from "./listing.ts";
import {
  TEMP_FILE_PREFIX,
  isContainedPath,
  isErrnoWithCode,
  metadataFilePath,
  statEtag,
} from "./paths.ts";
import {
  type SidecarMetadata,
  type LocalStorageDriverOptions,
  type LocalDriverFsOps,
  DEFAULT_FS_OPS,
  type ListWalkState,
} from "./types.ts";
import { isArray, isError, isFunc, isObject, isString, isUint8Array } from "@sunxjs/core/internal";

/** 批量删除默认有界并发数。 */
const DELETE_MANY_CONCURRENCY = 16;

/**
 * 本地文件系统存储驱动：基于 Bun 原生 `Bun.file` / `Bun.write` 与 `node:fs/promises`。
 * - 双重路径防护：词法路径约束 + 逐级 `lstat` 校验（仅对软链接调用 `realpath`），阻断目录穿越与软链接逃逸。
 * - 原子写入：先写入同目录临时文件（`.sunx-tmp-<uuid>`）再 `rename` 替换，失败自动清理临时文件。
 * - 流式读写与有序早停列举：支持 `ReadableStream` 流式落盘、Range 读取及按字典序剪枝早停的分页 `list()`。
 */
export class LocalStorageDriver implements StorageDriver {
  readonly #paths: LocalPaths;

  readonly #listing: DirectoryListing;

  readonly name: string;
  readonly #root: string;
  readonly #maxKeyLength: number;
  readonly #cleanupEmptyDirs: boolean;
  readonly #ensureRoot: boolean;
  readonly #presign:
    ((key: string, options?: StoragePresignOptions) => string | Promise<string>) | undefined;
  readonly #fs: LocalDriverFsOps;
  readonly #keyLocks = new Map<string, Promise<void>>();

  constructor(options: LocalStorageDriverOptions, fsOps?: Partial<LocalDriverFsOps>) {
    if (
      !options ||
      !isString(options.root) ||
      options.root.trim().length === 0 ||
      options.root.includes("\0")
    ) {
      throw new StorageConfigurationError(
        "LocalStorageDriver root must be a non-empty valid directory path.",
      );
    }
    if (
      options.name !== undefined &&
      (!isString(options.name) || options.name.trim().length === 0)
    ) {
      throw new StorageConfigurationError("LocalStorageDriver name must be a non-empty string.");
    }
    if (
      options.maxKeyLength !== undefined &&
      (!Number.isInteger(options.maxKeyLength) || options.maxKeyLength <= 0)
    ) {
      throw new StorageConfigurationError(
        "LocalStorageDriver maxKeyLength must be a positive integer.",
      );
    }
    if (options.presign !== undefined && !isFunc(options.presign)) {
      throw new StorageConfigurationError("LocalStorageDriver presign must be a function.");
    }
    let metadataDir: string | undefined;
    if (options.metadataDir !== undefined) {
      if (
        !isString(options.metadataDir) ||
        options.metadataDir.trim().length === 0 ||
        options.metadataDir.includes("\0")
      ) {
        throw new StorageConfigurationError(
          "LocalStorageDriver metadataDir must be a non-empty valid directory path.",
        );
      }
      metadataDir = path.resolve(options.metadataDir);
    }

    this.name = options.name?.trim() || "local";
    this.#root = path.resolve(options.root);
    if (metadataDir !== undefined && isContainedPath(metadataDir, this.#root)) {
      throw new StorageConfigurationError(
        "LocalStorageDriver metadataDir must not equal or contain root directory.",
      );
    }
    this.#maxKeyLength = options.maxKeyLength ?? DEFAULT_MAX_KEY_LENGTH;
    this.#cleanupEmptyDirs = options.cleanupEmptyDirs ?? false;
    this.#ensureRoot = options.ensureRoot ?? true;
    this.#presign = options.presign;
    this.#fs = fsOps ? { ...DEFAULT_FS_OPS, ...fsOps } : DEFAULT_FS_OPS;

    this.#paths = new LocalPaths({
      root: this.#root,
      metadataDir,
      cleanupEmptyDirs: this.#cleanupEmptyDirs,
      ensureRoot: this.#ensureRoot,
      fs: this.#fs,
    });

    this.#listing = new DirectoryListing({
      fs: this.#fs,
      isInternalMetaPath: (realRoot, fullPath) =>
        this.#paths.isInternalMetaPath(realRoot, fullPath),
      buildStatMetadata: this.#buildStatMetadata.bind(this),
    });
  }

  /** 返回解析后的绝对根目录路径。 */
  get root(): string {
    return this.#root;
  }

  async put(
    key: string,
    data: StorageData,
    options?: StoragePutOptions,
  ): Promise<StorageObjectMetadata> {
    const normalizedKey = normalizeStorageKey(key, { maxKeyLength: this.#maxKeyLength });
    return this.#withKeyLock(normalizedKey, async () => {
      const prepared = await this.#paths.preparePath(normalizedKey, true);
      const realParent = await this.#paths.ensureParentDir(prepared, normalizedKey);

      const tmpPath = path.join(realParent, `${TEMP_FILE_PREFIX}${crypto.randomUUID()}`);
      try {
        if (isReadableStream(data)) {
          await this.#writeStreamToFile(tmpPath, data);
        } else {
          const bytes = await toUint8Array(data);
          await Bun.write(tmpPath, bytes);
        }
        await rename(tmpPath, prepared.targetPath);
      } catch (error) {
        await rm(tmpPath, { force: true }).catch(() => undefined);
        throw error;
      }

      const inferredContentType = inferContentType(normalizedKey);
      const resolvedContentType = options?.contentType ?? inferredContentType;
      const customMetadata =
        options?.customMetadata !== undefined && Object.keys(options.customMetadata).length > 0
          ? { ...options.customMetadata }
          : undefined;
      const sidecar: SidecarMetadata | undefined =
        customMetadata !== undefined ||
        (options?.contentType !== undefined && options.contentType !== inferredContentType)
          ? {
              ...(options?.contentType !== undefined && options.contentType !== inferredContentType
                ? { contentType: options.contentType }
                : {}),
              ...(customMetadata !== undefined ? { customMetadata } : {}),
            }
          : undefined;
      await this.#writeMetadata(prepared.realRoot, normalizedKey, sidecar);

      const fileStat = await stat(prepared.targetPath);
      return freezeMetadata({
        key: normalizedKey,
        size: fileStat.size,
        contentType: resolvedContentType,
        etag: statEtag(fileStat.size, fileStat.mtimeMs),
        lastModified: fileStat.mtime,
        ...(customMetadata !== undefined ? { customMetadata } : {}),
      });
    });
  }

  async get(key: string, options?: StorageGetOptions): Promise<StorageReadResult | undefined> {
    const normalizedKey = normalizeStorageKey(key, { maxKeyLength: this.#maxKeyLength });
    assertValidRange(options?.range);

    const prepared = await this.#paths.tryPrepareExistingPath(normalizedKey);
    if (!prepared) return undefined;

    const fileStat = await this.#paths.resolveTargetStat(prepared);
    if (!fileStat || !fileStat.isFile()) return undefined;

    const sidecar = await this.#readMetadata(prepared.realRoot, normalizedKey);
    const metadata = this.#buildStatMetadata(
      normalizedKey,
      fileStat.size,
      fileStat.mtimeMs,
      fileStat.mtime,
      sidecar,
    );
    const file = Bun.file(prepared.targetPath);

    let body: ReadableStream<Uint8Array>;
    if (options?.range !== undefined) {
      const { start, end } = options.range;
      if (start >= fileStat.size || (end !== undefined && start === end)) {
        body = bytesToStream(new Uint8Array(0));
      } else {
        const sliced = end === undefined ? file.slice(start) : file.slice(start, end);
        body = sliced.stream();
      }
    } else if (fileStat.size === 0) {
      body = bytesToStream(new Uint8Array(0));
    } else {
      body = file.stream();
    }

    return Object.freeze({ body, metadata });
  }

  async stat(key: string): Promise<StorageObjectMetadata | undefined> {
    const normalizedKey = normalizeStorageKey(key, { maxKeyLength: this.#maxKeyLength });
    const prepared = await this.#paths.tryPrepareExistingPath(normalizedKey);
    if (!prepared) return undefined;

    const fileStat = await this.#paths.resolveTargetStat(prepared);
    if (!fileStat || !fileStat.isFile()) return undefined;
    const sidecar = await this.#readMetadata(prepared.realRoot, normalizedKey);
    return this.#buildStatMetadata(
      normalizedKey,
      fileStat.size,
      fileStat.mtimeMs,
      fileStat.mtime,
      sidecar,
    );
  }

  async exists(key: string): Promise<boolean> {
    const normalizedKey = normalizeStorageKey(key, { maxKeyLength: this.#maxKeyLength });
    const prepared = await this.#paths.tryPrepareExistingPath(normalizedKey);
    if (!prepared) return false;
    const fileStat = await this.#paths.resolveTargetStat(prepared);
    return Boolean(fileStat?.isFile());
  }

  async delete(key: string): Promise<boolean> {
    const normalizedKey = normalizeStorageKey(key, { maxKeyLength: this.#maxKeyLength });
    return this.#withKeyLock(normalizedKey, () => this.#paths.deleteNormalized(normalizedKey));
  }

  async deleteMany(keys: readonly string[]): Promise<number> {
    if (keys.length === 0) return 0;
    const uniqueKeys = Array.from(
      new Set(keys.map((key) => normalizeStorageKey(key, { maxKeyLength: this.#maxKeyLength }))),
    );
    let deleted = 0;
    for (let i = 0; i < uniqueKeys.length; i += DELETE_MANY_CONCURRENCY) {
      const batch = uniqueKeys.slice(i, i + DELETE_MANY_CONCURRENCY);
      const results = await Promise.all(
        batch.map((key) => this.#withKeyLock(key, () => this.#paths.deleteNormalized(key))),
      );
      for (const removed of results) {
        if (removed) deleted++;
      }
    }
    return deleted;
  }

  async copy(
    sourceKey: string,
    destinationKey: string,
    options?: StorageCopyOptions,
  ): Promise<StorageObjectMetadata> {
    const normalizedSource = normalizeStorageKey(sourceKey, { maxKeyLength: this.#maxKeyLength });
    const normalizedDest = normalizeStorageKey(destinationKey, {
      maxKeyLength: this.#maxKeyLength,
    });

    return this.#withKeyLock(normalizedDest, async () => {
      const sourcePrepared = await this.#paths.tryPrepareExistingPath(normalizedSource);
      if (!sourcePrepared) {
        throw new StorageNotFoundError(normalizedSource);
      }
      const sourceStat = await this.#paths.resolveTargetStat(sourcePrepared);
      if (!sourceStat || !sourceStat.isFile()) {
        throw new StorageNotFoundError(normalizedSource);
      }

      const sourceSidecar = await this.#readMetadata(sourcePrepared.realRoot, normalizedSource);
      const destPrepared = await this.#paths.preparePath(normalizedDest, true);
      const realParent = await this.#paths.ensureParentDir(destPrepared, normalizedDest);

      const tmpPath = path.join(realParent, `${TEMP_FILE_PREFIX}${crypto.randomUUID()}`);
      try {
        await copyFile(sourcePrepared.targetPath, tmpPath);
        await rename(tmpPath, destPrepared.targetPath);
      } catch (error) {
        await rm(tmpPath, { force: true }).catch(() => undefined);
        throw error;
      }

      const inferredDestType = inferContentType(normalizedDest);
      const resolvedContentType =
        options?.contentType ?? sourceSidecar?.contentType ?? inferredDestType;
      const rawCustomMeta =
        options?.customMetadata !== undefined
          ? options.customMetadata
          : sourceSidecar?.customMetadata;
      const customMetadata =
        rawCustomMeta !== undefined && Object.keys(rawCustomMeta).length > 0
          ? { ...rawCustomMeta }
          : undefined;
      const sidecar: SidecarMetadata | undefined =
        customMetadata !== undefined ||
        (resolvedContentType !== undefined && resolvedContentType !== inferredDestType)
          ? {
              ...(resolvedContentType !== undefined && resolvedContentType !== inferredDestType
                ? { contentType: resolvedContentType }
                : {}),
              ...(customMetadata !== undefined ? { customMetadata } : {}),
            }
          : undefined;
      await this.#writeMetadata(destPrepared.realRoot, normalizedDest, sidecar);

      const destStat = await stat(destPrepared.targetPath);
      return freezeMetadata({
        key: normalizedDest,
        size: destStat.size,
        contentType: resolvedContentType,
        etag: statEtag(destStat.size, destStat.mtimeMs),
        lastModified: destStat.mtime,
        ...(customMetadata !== undefined ? { customMetadata } : {}),
      });
    });
  }

  async list(options?: StorageListOptions): Promise<StorageListResult> {
    const normalizedPrefix =
      options?.prefix === undefined
        ? ""
        : normalizeStoragePrefix(options.prefix, {
            maxKeyLength: this.#maxKeyLength,
            preserveTrailingSlash: true,
          });
    const { prefix, delimiter, limit, cursor } = normalizeListParams({
      ...options,
      prefix: normalizedPrefix,
    });
    const after = cursor === undefined ? undefined : decodeStorageCursor(cursor);

    const realRoot = await this.#paths.resolveRealRoot(false);
    if (realRoot === undefined) {
      return Object.freeze({
        objects: Object.freeze([]),
        prefixes: Object.freeze([]),
        truncated: false,
      });
    }

    const start = await this.#listing.resolveListStartDir(realRoot, prefix);
    if (start === undefined) {
      return Object.freeze({
        objects: Object.freeze([]),
        prefixes: Object.freeze([]),
        truncated: false,
      });
    }

    const state: ListWalkState = {
      filterPrefix: prefix,
      delimiter,
      limit,
      after,
      objects: [],
      prefixes: [],
      ancestors: new Set<string>(),
      count: 0,
      lastSortKey: undefined,
      lastPrefix: undefined,
      truncated: false,
    };

    await this.#listing.walkDirectorySorted(
      realRoot,
      start.dirPath,
      start.relativeDirPrefix,
      state,
    );

    const nextCursor =
      state.truncated && state.lastSortKey !== undefined
        ? encodeStorageCursor(state.lastSortKey)
        : undefined;

    return Object.freeze({
      objects: Object.freeze(state.objects),
      prefixes: Object.freeze(state.prefixes),
      ...(nextCursor === undefined ? {} : { cursor: nextCursor }),
      truncated: state.truncated,
    });
  }

  presign(key: string, options?: StoragePresignOptions): string | Promise<string> {
    const normalizedKey = normalizeStorageKey(key, { maxKeyLength: this.#maxKeyLength });
    if (!this.#presign) {
      throw new StorageCapabilityError("presign", this.name);
    }
    return this.#presign(normalizedKey, options);
  }

  /** 对同一 driver 实例上针对同一规范化目标键的变更操作按 FIFO 串行化，不同键完全并行且异常必释放。 */
  async #withKeyLock<T>(normalizedKey: string, fn: () => Promise<T>): Promise<T> {
    const prev = this.#keyLocks.get(normalizedKey);
    let release!: () => void;
    const current = new Promise<void>((resolve) => {
      release = resolve;
    });
    const tail = prev ? prev.then(() => current) : current;
    this.#keyLocks.set(normalizedKey, tail);
    if (prev) {
      await prev;
    }
    try {
      return await fn();
    } finally {
      release();
      if (this.#keyLocks.get(normalizedKey) === tail) {
        this.#keyLocks.delete(normalizedKey);
      }
    }
  }

  /** 将 `ReadableStream` 逐块写入临时文件并关闭句柄（兼容空流与 Windows 重命名语义）。 */
  async #writeStreamToFile(tmpPath: string, stream: ReadableStream<Uint8Array>): Promise<void> {
    const writer = Bun.file(tmpPath).writer();
    const reader = stream.getReader();
    let writtenAny = false;
    try {
      while (true) {
        const { done, value } = await reader.read();
        if (done) break;
        const chunk = isUint8Array(value)
          ? value
          : new Uint8Array(
              (value as ArrayBufferView).buffer,
              (value as ArrayBufferView).byteOffset,
              (value as ArrayBufferView).byteLength,
            );
        if (chunk.byteLength > 0) {
          writtenAny = true;
          await writer.write(chunk);
        }
      }
      if (!writtenAny) {
        // 确保 0 字节流也能在磁盘上落盘为空文件。
        await writer.write(new Uint8Array(0));
      }
      await writer.end();
    } catch (error) {
      await reader.cancel(error).catch(() => undefined);
      await Promise.resolve(writer.end(isError(error) ? error : new Error(String(error)))).catch(
        () => undefined,
      );
      throw error;
    } finally {
      try {
        reader.releaseLock();
      } catch {
        // 忽略已释放状态。
      }
    }
  }

  #buildStatMetadata(
    key: string,
    size: number,
    mtimeMs: number,
    mtime: Date,
    sidecar?: SidecarMetadata,
  ): StorageObjectMetadata {
    return freezeMetadata({
      key,
      size,
      contentType: sidecar?.contentType ?? inferContentType(key),
      etag: statEtag(size, mtimeMs),
      lastModified: mtime,
      ...(sidecar?.customMetadata !== undefined ? { customMetadata: sidecar.customMetadata } : {}),
    });
  }

  async #readMetadata(
    realRoot: string,
    normalizedKey: string,
  ): Promise<SidecarMetadata | undefined> {
    const metaRoot = this.#paths.resolveMetaRoot(realRoot);
    const metaPath = metadataFilePath(metaRoot, normalizedKey);
    try {
      const text = await readFile(metaPath, "utf8");
      const parsed = JSON.parse(text) as unknown;
      if (typeof parsed !== "object" || parsed === null || isArray(parsed)) {
        return undefined;
      }
      const record = parsed as Record<string, unknown>;
      if (record.version !== 1 || record.key !== normalizedKey) {
        return undefined;
      }
      const contentType = isString(record.contentType) ? record.contentType : undefined;
      let customMetadata: Record<string, string> | undefined;
      if (isObject(record.customMetadata) && !isArray(record.customMetadata)) {
        const clean: Record<string, string> = {};
        let count = 0;
        for (const [k, v] of Object.entries(record.customMetadata)) {
          if (isString(v)) {
            clean[k] = v;
            count++;
          }
        }
        if (count > 0) customMetadata = clean;
      }
      if (contentType === undefined && customMetadata === undefined) return undefined;
      return {
        ...(contentType !== undefined ? { contentType } : {}),
        ...(customMetadata !== undefined ? { customMetadata } : {}),
      };
    } catch (error) {
      if (isErrnoWithCode(error, ["ENOENT", "ENOTDIR"])) return undefined;
      return undefined;
    }
  }

  async #writeMetadata(
    realRoot: string,
    normalizedKey: string,
    sidecar: SidecarMetadata | undefined,
  ): Promise<void> {
    if (sidecar === undefined) {
      await this.#paths.deleteMetadataFile(realRoot, normalizedKey);
      return;
    }
    const metaRoot = this.#paths.resolveMetaRoot(realRoot);
    const metaPath = metadataFilePath(metaRoot, normalizedKey);
    const shardDir = path.dirname(metaPath);
    await mkdir(shardDir, { recursive: true });
    const tmpPath = path.join(shardDir, `${TEMP_FILE_PREFIX}${crypto.randomUUID()}`);
    try {
      await Bun.write(
        tmpPath,
        JSON.stringify({
          version: 1,
          key: normalizedKey,
          ...sidecar,
        }),
      );
      await rename(tmpPath, metaPath);
    } catch (error) {
      await rm(tmpPath, { force: true }).catch(() => undefined);
      throw error;
    }
  }
}
