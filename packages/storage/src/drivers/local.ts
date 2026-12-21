import {
  copyFile,
  lstat,
  mkdir,
  readFile,
  readdir,
  realpath,
  rename,
  rm,
  rmdir,
  stat,
  unlink,
} from "node:fs/promises";
import path from "node:path";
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
} from "../contracts.ts";
import {
  assertValidRange,
  bytesToStream,
  freezeMetadata,
  isReadableStream,
  toUint8Array,
} from "../data.ts";
import {
  StorageCapabilityError,
  StorageConfigurationError,
  StorageKeyError,
  StorageNotFoundError,
} from "../errors.ts";
import {
  DEFAULT_MAX_KEY_LENGTH,
  inferContentType,
  normalizeStorageKey,
  normalizeStoragePrefix,
} from "../key.ts";
import {
  compareStorageKeys,
  decodeStorageCursor,
  encodeStorageCursor,
  normalizeListParams,
} from "../list.ts";

/** 原子写入临时文件前缀；列举时会自动忽略，防止在途写入泄露。 */
const TEMP_FILE_PREFIX = ".sunx-tmp-";

/** 自定义元数据与非默认 `contentType` 的轻量 sidecar 文件后缀；列举时自动排除。 */
const META_FILE_SUFFIX = ".meta.json";

/** 批量删除默认有界并发数。 */
const DELETE_MANY_CONCURRENCY = 16;

interface SidecarMetadata {
  readonly contentType?: string;
  readonly customMetadata?: Record<string, string>;
}

/** `LocalStorageDriver` 配置选项。 */
export interface LocalStorageDriverOptions {
  /** 存储根目录路径（必填，自动转为绝对路径）。 */
  readonly root: string;
  /** 驱动标识名，默认 `"local"`。 */
  readonly name?: string;
  /** 对象键与前缀的最大 UTF-8 字节长度，默认 `1024`。 */
  readonly maxKeyLength?: number;
  /** 删除对象后是否清理空的父目录（绝不删除根目录自身），默认 `false`。 */
  readonly cleanupEmptyDirs?: boolean;
  /** 根目录不存在时是否在写入操作前自动创建，默认 `true`。 */
  readonly ensureRoot?: boolean;
  /** 可选自定义预签名 URL 回调（例如接入自建签名下载网关）；未配置时 `presign()` 抛出 `StorageCapabilityError`。 */
  readonly presign?: (key: string, options?: StoragePresignOptions) => string | Promise<string>;
}

function isErrnoWithCode(error: unknown, codes: readonly string[]): boolean {
  if (typeof error !== "object" || error === null || !("code" in error)) return false;
  const code = (error as { code?: unknown }).code;
  return typeof code === "string" && codes.includes(code);
}

/** 判断规范化绝对路径 `candidate` 是否位于 `root` 之内（含等于 `root`）。 */
function isContainedPath(root: string, candidate: string): boolean {
  const rel = path.relative(root, candidate);
  if (rel === "") return true;
  if (rel === ".." || rel.startsWith(`..${path.sep}`) || path.isAbsolute(rel)) return false;
  return true;
}

/** 基于文件大小与修改时间生成 O(1) 实体标签，避免对大文件做全量哈希 I/O。 */
function statEtag(size: number, mtimeMs: number): string {
  return `"${size.toString(16)}-${Math.trunc(mtimeMs).toString(16)}"`;
}

/** @internal 供单元测试注入的文件系统目录项最小契约。 */
export interface LocalDriverDirentLike {
  readonly name: string;
  isSymbolicLink(): boolean;
  isDirectory(): boolean;
  isFile(): boolean;
}

/** @internal 供单元测试注入的文件系统 stat 最小契约。 */
export interface LocalDriverStatsLike {
  readonly size: number;
  readonly mtimeMs: number;
  readonly mtime: Date;
  isSymbolicLink(): boolean;
  isDirectory(): boolean;
  isFile(): boolean;
}

/** @internal 供单元测试注入的文件系统原语，默认使用 `node:fs/promises`。 */
export interface LocalDriverFsOps {
  readonly lstat: (p: string) => Promise<LocalDriverStatsLike>;
  readonly realpath: (p: string) => Promise<string>;
  readonly readdir: (p: string) => Promise<readonly LocalDriverDirentLike[]>;
  readonly stat: (p: string) => Promise<LocalDriverStatsLike>;
}

const DEFAULT_FS_OPS: LocalDriverFsOps = {
  lstat: (p) => lstat(p),
  realpath: (p) => realpath(p),
  readdir: (p) => readdir(p, { withFileTypes: true }),
  stat: (p) => stat(p),
};

interface PreparedPath {
  readonly targetPath: string;
  readonly realRoot: string;
  readonly exists: boolean;
  readonly lastStat: LocalDriverStatsLike | undefined;
  readonly parentConfirmedDir: boolean;
}

interface ListWalkState {
  readonly filterPrefix: string;
  readonly delimiter: string;
  readonly limit: number;
  readonly after: string | undefined;
  readonly objects: StorageObjectMetadata[];
  readonly prefixes: string[];
  readonly ancestors: Set<string>;
  count: number;
  lastSortKey: string | undefined;
  lastPrefix: string | undefined;
  truncated: boolean;
}

type WalkEntry =
  | {
      readonly kind: "dir";
      readonly sortName: string;
      readonly name: string;
      readonly fullPath: string;
    }
  | {
      readonly kind: "file";
      readonly sortName: string;
      readonly name: string;
      readonly fullPath: string;
      readonly resolvedStat?: LocalDriverStatsLike;
    };

/**
 * 本地文件系统存储驱动：基于 Bun 原生 `Bun.file` / `Bun.write` 与 `node:fs/promises`。
 * - 双重路径防护：词法路径约束 + 逐级 `lstat` 校验（仅对软链接调用 `realpath`），阻断目录穿越与软链接逃逸。
 * - 原子写入：先写入同目录临时文件（`.sunx-tmp-<uuid>`）再 `rename` 替换，失败自动清理临时文件。
 * - 流式读写与有序早停列举：支持 `ReadableStream` 流式落盘、Range 读取及按字典序剪枝早停的分页 `list()`。
 */
export class LocalStorageDriver implements StorageDriver {
  readonly name: string;
  readonly #root: string;
  readonly #maxKeyLength: number;
  readonly #cleanupEmptyDirs: boolean;
  readonly #ensureRoot: boolean;
  readonly #presign:
    ((key: string, options?: StoragePresignOptions) => string | Promise<string>) | undefined;
  readonly #fs: LocalDriverFsOps;
  #realRoot: string | undefined;

  constructor(options: LocalStorageDriverOptions, fsOps?: Partial<LocalDriverFsOps>) {
    if (
      !options ||
      typeof options.root !== "string" ||
      options.root.trim().length === 0 ||
      options.root.includes("\0")
    ) {
      throw new StorageConfigurationError(
        "LocalStorageDriver root must be a non-empty valid directory path.",
      );
    }
    if (
      options.name !== undefined &&
      (typeof options.name !== "string" || options.name.trim().length === 0)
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
    if (options.presign !== undefined && typeof options.presign !== "function") {
      throw new StorageConfigurationError("LocalStorageDriver presign must be a function.");
    }

    this.name = options.name?.trim() || "local";
    this.#root = path.resolve(options.root);
    this.#maxKeyLength = options.maxKeyLength ?? DEFAULT_MAX_KEY_LENGTH;
    this.#cleanupEmptyDirs = options.cleanupEmptyDirs ?? false;
    this.#ensureRoot = options.ensureRoot ?? true;
    this.#presign = options.presign;
    this.#fs = fsOps ? { ...DEFAULT_FS_OPS, ...fsOps } : DEFAULT_FS_OPS;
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
    const prepared = await this.#preparePath(normalizedKey, true);
    const realParent = await this.#ensureParentDir(prepared, normalizedKey);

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
    await this.#writeSidecar(prepared.targetPath, realParent, sidecar);

    const fileStat = await stat(prepared.targetPath);
    return freezeMetadata({
      key: normalizedKey,
      size: fileStat.size,
      contentType: resolvedContentType,
      etag: statEtag(fileStat.size, fileStat.mtimeMs),
      lastModified: fileStat.mtime,
      ...(customMetadata !== undefined ? { customMetadata } : {}),
    });
  }

  async get(key: string, options?: StorageGetOptions): Promise<StorageReadResult | undefined> {
    const normalizedKey = normalizeStorageKey(key, { maxKeyLength: this.#maxKeyLength });
    assertValidRange(options?.range);

    const prepared = await this.#tryPrepareExistingPath(normalizedKey);
    if (!prepared) return undefined;

    const fileStat = await this.#resolveTargetStat(prepared);
    if (!fileStat || !fileStat.isFile()) return undefined;

    const sidecar = await this.#readSidecar(prepared.targetPath);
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
    const prepared = await this.#tryPrepareExistingPath(normalizedKey);
    if (!prepared) return undefined;

    const fileStat = await this.#resolveTargetStat(prepared);
    if (!fileStat || !fileStat.isFile()) return undefined;
    const sidecar = await this.#readSidecar(prepared.targetPath);
    return this.#buildStatMetadata(
      normalizedKey,
      fileStat.size,
      fileStat.mtimeMs,
      fileStat.mtime,
      sidecar,
    );
  }

  async exists(key: string): Promise<boolean> {
    return (await this.stat(key)) !== undefined;
  }

  async delete(key: string): Promise<boolean> {
    return this.#deleteNormalized(normalizeStorageKey(key, { maxKeyLength: this.#maxKeyLength }));
  }

  async deleteMany(keys: readonly string[]): Promise<number> {
    if (keys.length === 0) return 0;
    const uniqueKeys = Array.from(
      new Set(keys.map((key) => normalizeStorageKey(key, { maxKeyLength: this.#maxKeyLength }))),
    );
    let deleted = 0;
    for (let i = 0; i < uniqueKeys.length; i += DELETE_MANY_CONCURRENCY) {
      const batch = uniqueKeys.slice(i, i + DELETE_MANY_CONCURRENCY);
      const results = await Promise.all(batch.map((key) => this.#deleteNormalized(key)));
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

    const sourcePrepared = await this.#tryPrepareExistingPath(normalizedSource);
    if (!sourcePrepared) {
      throw new StorageNotFoundError(normalizedSource);
    }
    const sourceStat = await this.#resolveTargetStat(sourcePrepared);
    if (!sourceStat || !sourceStat.isFile()) {
      throw new StorageNotFoundError(normalizedSource);
    }

    const sourceSidecar = await this.#readSidecar(sourcePrepared.targetPath);
    const destPrepared = await this.#preparePath(normalizedDest, true);
    const realParent = await this.#ensureParentDir(destPrepared, normalizedDest);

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
    await this.#writeSidecar(destPrepared.targetPath, realParent, sidecar);

    const destStat = await stat(destPrepared.targetPath);
    return freezeMetadata({
      key: normalizedDest,
      size: destStat.size,
      contentType: resolvedContentType,
      etag: statEtag(destStat.size, destStat.mtimeMs),
      lastModified: destStat.mtime,
      ...(customMetadata !== undefined ? { customMetadata } : {}),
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

    const realRoot = await this.#resolveRealRoot(false);
    if (realRoot === undefined) {
      return Object.freeze({
        objects: Object.freeze([]),
        prefixes: Object.freeze([]),
        truncated: false,
      });
    }

    const start = await this.#resolveListStartDir(realRoot, prefix);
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

    await this.#walkDirectorySorted(realRoot, start.dirPath, start.relativeDirPrefix, state);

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

  /** 将 `ReadableStream` 逐块写入临时文件并关闭句柄（兼容空流与 Windows 重命名语义）。 */
  async #writeStreamToFile(tmpPath: string, stream: ReadableStream<Uint8Array>): Promise<void> {
    const writer = Bun.file(tmpPath).writer();
    const reader = stream.getReader();
    let writtenAny = false;
    try {
      while (true) {
        const { done, value } = await reader.read();
        if (done) break;
        const chunk =
          value instanceof Uint8Array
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
      await Promise.resolve(
        writer.end(error instanceof Error ? error : new Error(String(error))),
      ).catch(() => undefined);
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

  async #readSidecar(targetPath: string): Promise<SidecarMetadata | undefined> {
    try {
      const text = await readFile(`${targetPath}${META_FILE_SUFFIX}`, "utf8");
      const parsed = JSON.parse(text) as unknown;
      if (typeof parsed !== "object" || parsed === null || Array.isArray(parsed)) {
        return undefined;
      }
      const record = parsed as Record<string, unknown>;
      const contentType = typeof record.contentType === "string" ? record.contentType : undefined;
      let customMetadata: Record<string, string> | undefined;
      if (
        typeof record.customMetadata === "object" &&
        record.customMetadata !== null &&
        !Array.isArray(record.customMetadata)
      ) {
        const clean: Record<string, string> = {};
        let count = 0;
        for (const [k, v] of Object.entries(record.customMetadata)) {
          if (typeof v === "string") {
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

  async #writeSidecar(
    targetPath: string,
    realParent: string,
    sidecar: SidecarMetadata | undefined,
  ): Promise<void> {
    const sidecarPath = `${targetPath}${META_FILE_SUFFIX}`;
    if (sidecar === undefined) {
      await rm(sidecarPath, { force: true }).catch(() => undefined);
      return;
    }
    const tmpPath = path.join(realParent, `${TEMP_FILE_PREFIX}${crypto.randomUUID()}`);
    try {
      await Bun.write(tmpPath, JSON.stringify(sidecar));
      await rename(tmpPath, sidecarPath);
    } catch (error) {
      await rm(tmpPath, { force: true }).catch(() => undefined);
      throw error;
    }
  }

  /** 词法校验目标路径必须严格位于根目录内（不能等于根目录自身）。 */
  #resolveLexicalPath(normalizedKey: string): {
    readonly targetPath: string;
    readonly segments: readonly string[];
  } {
    const segments = normalizedKey.split("/");
    const targetPath = path.resolve(this.#root, ...segments);
    const rel = path.relative(this.#root, targetPath);
    if (rel === "" || rel === ".." || rel.startsWith(`..${path.sep}`) || path.isAbsolute(rel)) {
      throw new StorageKeyError(`Storage key "${normalizedKey}" escapes root directory.`);
    }
    return { targetPath, segments };
  }

  async #resolveTargetStat(prepared: PreparedPath): Promise<LocalDriverStatsLike | undefined> {
    if (prepared.lastStat !== undefined) return prepared.lastStat;
    try {
      return await this.#fs.stat(prepared.targetPath);
    } catch (error) {
      if (isErrnoWithCode(error, ["ENOENT", "ENOTDIR"])) return undefined;
      throw error;
    }
  }

  async #ensureParentDir(prepared: PreparedPath, normalizedKey: string): Promise<string> {
    const parentDir = path.dirname(prepared.targetPath);
    if (prepared.parentConfirmedDir) return parentDir;
    await mkdir(parentDir, { recursive: true });
    // 创建父目录或途经软链接后再次校验真实路径，防范并发软链接替换。
    const realParent = await this.#fs.realpath(parentDir);
    if (!isContainedPath(prepared.realRoot, realParent)) {
      throw new StorageKeyError(
        `Storage key "${normalizedKey}" escapes root directory via symbolic link.`,
      );
    }
    return realParent;
  }

  async #deleteNormalized(normalizedKey: string): Promise<boolean> {
    const prepared = await this.#tryPrepareExistingPath(normalizedKey);
    if (!prepared) return false;

    try {
      const entryStat = prepared.lastStat ?? (await this.#fs.lstat(prepared.targetPath));
      if (entryStat.isDirectory()) return false;
      await unlink(prepared.targetPath);
      await rm(`${prepared.targetPath}${META_FILE_SUFFIX}`, { force: true }).catch(() => undefined);
    } catch (error) {
      if (isErrnoWithCode(error, ["ENOENT", "ENOTDIR"])) return false;
      throw error;
    }

    if (this.#cleanupEmptyDirs) {
      await this.#cleanupParents(path.dirname(prepared.targetPath), prepared.realRoot);
    }
    return true;
  }

  /** 解析并缓存根目录真实路径；目录尚未创建时不缓存，待创建后再写入缓存。 */
  async #resolveRealRoot(createIfMissing: boolean): Promise<string | undefined> {
    if (this.#realRoot !== undefined) {
      return this.#realRoot;
    }
    try {
      const resolved = await this.#fs.realpath(this.#root);
      this.#realRoot = resolved;
      return resolved;
    } catch (error) {
      if (createIfMissing && isErrnoWithCode(error, ["ENOENT"]) && this.#ensureRoot) {
        await mkdir(this.#root, { recursive: true });
        const resolved = await this.#fs.realpath(this.#root);
        this.#realRoot = resolved;
        return resolved;
      }
      if (!createIfMissing && isErrnoWithCode(error, ["ENOENT", "ENOTDIR"])) {
        return undefined;
      }
      throw error;
    }
  }

  /** 逐段校验路径（仅对软链接调用 `realpath`），阻断软链接逃逸与悬空软链接穿越。 */
  async #assertNoSymlinkEscape(
    realRoot: string,
    segments: readonly string[],
    normalizedKey: string,
  ): Promise<{
    readonly targetPath: string;
    readonly exists: boolean;
    readonly lastStat: LocalDriverStatsLike | undefined;
    readonly parentConfirmedDir: boolean;
  }> {
    let current = realRoot;
    let parentConfirmedDir = true;
    let lastStat: LocalDriverStatsLike | undefined;
    const lastIndex = segments.length - 1;

    for (let i = 0; i < segments.length; i++) {
      const next = path.join(current, segments[i]!);
      try {
        const info = await this.#fs.lstat(next);
        if (info.isSymbolicLink()) {
          let resolved: string;
          try {
            resolved = await this.#fs.realpath(next);
          } catch {
            throw new StorageKeyError(
              `Storage key "${normalizedKey}" traverses a broken or disallowed symbolic link.`,
            );
          }
          if (!isContainedPath(realRoot, resolved)) {
            throw new StorageKeyError(
              `Storage key "${normalizedKey}" escapes root directory via symbolic link.`,
            );
          }
          current = resolved;
          parentConfirmedDir = false;
        } else {
          // 父路径已在 realRoot 内且当前段为常规目录/文件，不可能通过软链接逃逸。
          current = next;
          if (i < lastIndex) {
            parentConfirmedDir = parentConfirmedDir && info.isDirectory();
          } else {
            lastStat = info;
          }
        }
      } catch (error) {
        if (isErrnoWithCode(error, ["ENOENT", "ENOTDIR"])) {
          // 剩余子路径尚未存在；将剩余段拼接到已校验的安全前缀后返回。
          const rest = segments.slice(i);
          return {
            targetPath: path.resolve(current, ...rest),
            exists: false,
            lastStat: undefined,
            parentConfirmedDir:
              i === lastIndex && parentConfirmedDir && isErrnoWithCode(error, ["ENOENT"]),
          };
        }
        throw error;
      }
    }
    return {
      targetPath: current,
      exists: true,
      lastStat,
      parentConfirmedDir,
    };
  }

  async #preparePath(normalizedKey: string, createRootIfMissing: boolean): Promise<PreparedPath> {
    const { segments } = this.#resolveLexicalPath(normalizedKey);
    const realRoot = (await this.#resolveRealRoot(createRootIfMissing))!;

    const walk = await this.#assertNoSymlinkEscape(realRoot, segments, normalizedKey);
    if (
      !isContainedPath(realRoot, walk.targetPath) ||
      path.relative(realRoot, walk.targetPath) === ""
    ) {
      throw new StorageKeyError(`Storage key "${normalizedKey}" escapes root directory.`);
    }
    return {
      targetPath: walk.targetPath,
      realRoot,
      exists: walk.exists,
      lastStat: walk.lastStat,
      parentConfirmedDir: walk.parentConfirmedDir,
    };
  }

  async #tryPrepareExistingPath(normalizedKey: string): Promise<PreparedPath | undefined> {
    const { segments } = this.#resolveLexicalPath(normalizedKey);
    const realRoot = await this.#resolveRealRoot(false);
    if (realRoot === undefined) return undefined;

    const walk = await this.#assertNoSymlinkEscape(realRoot, segments, normalizedKey);
    if (
      !isContainedPath(realRoot, walk.targetPath) ||
      path.relative(realRoot, walk.targetPath) === ""
    ) {
      throw new StorageKeyError(`Storage key "${normalizedKey}" escapes root directory.`);
    }
    if (!walk.exists) return undefined;
    return {
      targetPath: walk.targetPath,
      realRoot,
      exists: true,
      lastStat: walk.lastStat,
      parentConfirmedDir: walk.parentConfirmedDir,
    };
  }

  /** 删除文件后按需向上清理空目录，严格停在 `realRoot` 之内。 */
  async #cleanupParents(startDir: string, realRoot: string): Promise<void> {
    let current = path.resolve(startDir);
    while (current !== realRoot && isContainedPath(realRoot, current)) {
      try {
        await rmdir(current);
      } catch {
        break;
      }
      const parent = path.dirname(current);
      if (parent === current) break;
      current = parent;
    }
  }

  /** 安全解析软链接目标；悬空、越界或不可访问时返回 `undefined`（用于列举阶段静默跳过）。 */
  async #resolveContainedSymlink(
    realRoot: string,
    fullPath: string,
  ): Promise<{ readonly path: string; readonly stat: LocalDriverStatsLike } | undefined> {
    let resolved: string;
    try {
      resolved = await this.#fs.realpath(fullPath);
    } catch {
      return undefined;
    }
    if (!isContainedPath(realRoot, resolved)) return undefined;
    try {
      const resolvedStat = await this.#fs.stat(resolved);
      return { path: resolved, stat: resolvedStat };
    } catch {
      return undefined;
    }
  }

  /** 若列举前缀包含目录段，直接定位到最深静态目录以跳过无关上层目录扫描；越界软链接视为空结果。 */
  async #resolveListStartDir(
    realRoot: string,
    filterPrefix: string,
  ): Promise<{ readonly dirPath: string; readonly relativeDirPrefix: string } | undefined> {
    const lastSlash = filterPrefix.lastIndexOf("/");
    if (lastSlash === -1) {
      return { dirPath: realRoot, relativeDirPrefix: "" };
    }
    const staticDirPrefix = filterPrefix.slice(0, lastSlash);
    const segments = staticDirPrefix.split("/");
    let current = realRoot;
    for (const segment of segments) {
      const next = path.join(current, segment);
      let info: LocalDriverStatsLike;
      try {
        info = await this.#fs.lstat(next);
      } catch (error) {
        if (isErrnoWithCode(error, ["ENOENT", "ENOTDIR"])) return undefined;
        throw error;
      }
      if (info.isSymbolicLink()) {
        const linked = await this.#resolveContainedSymlink(realRoot, next);
        if (!linked || !linked.stat.isDirectory()) return undefined;
        current = linked.path;
      } else if (info.isDirectory()) {
        current = next;
      } else {
        return undefined;
      }
    }
    return { dirPath: current, relativeDirPrefix: staticDirPrefix };
  }

  #recordPrefix(state: ListWalkState, commonPrefix: string): void {
    if (state.lastPrefix === commonPrefix) return;
    state.lastPrefix = commonPrefix;
    if (state.after !== undefined && commonPrefix <= state.after) return;
    if (state.count >= state.limit) {
      state.truncated = true;
      return;
    }
    state.prefixes.push(commonPrefix);
    state.count++;
    state.lastSortKey = commonPrefix;
  }

  #recordObject(state: ListWalkState, entryKey: string, fileStat: LocalDriverStatsLike): void {
    if (state.after !== undefined && entryKey <= state.after) return;
    if (state.count >= state.limit) {
      state.truncated = true;
      return;
    }
    state.objects.push(
      this.#buildStatMetadata(entryKey, fileStat.size, fileStat.mtimeMs, fileStat.mtime),
    );
    state.count++;
    state.lastSortKey = entryKey;
  }

  /** 快速探测目录子树中是否存在至少一个有效文件（用于 `delimiter` 折叠前缀时忽略空目录）。 */
  async #hasAnyFile(realRoot: string, dirPath: string, ancestors: Set<string>): Promise<boolean> {
    if (ancestors.has(dirPath)) return false;
    ancestors.add(dirPath);
    try {
      let entries: readonly LocalDriverDirentLike[];
      try {
        entries = await this.#fs.readdir(dirPath);
      } catch (error) {
        if (isErrnoWithCode(error, ["ENOENT", "ENOTDIR"])) return false;
        throw error;
      }

      const subDirs: string[] = [];
      for (const entry of entries) {
        if (entry.name.startsWith(TEMP_FILE_PREFIX) || entry.name.endsWith(META_FILE_SUFFIX)) {
          continue;
        }
        const fullPath = path.join(dirPath, entry.name);
        if (entry.isFile()) return true;
        if (entry.isDirectory()) {
          subDirs.push(fullPath);
        } else if (entry.isSymbolicLink()) {
          const linked = await this.#resolveContainedSymlink(realRoot, fullPath);
          if (!linked) continue;
          if (linked.stat.isFile()) return true;
          if (linked.stat.isDirectory()) subDirs.push(linked.path);
        }
      }

      for (const subDir of subDirs) {
        if (await this.#hasAnyFile(realRoot, subDir, ancestors)) {
          return true;
        }
      }
      return false;
    } finally {
      ancestors.delete(dirPath);
    }
  }

  /**
   * 按严格字典序遍历目录：目录以 `${name}/` 参与排序以确保与完整键字典序一致；
   * 结合前缀剪枝、游标跳过、`delimiter` 目录折叠与 `limit` 达标早停，避免全树 `stat()`。
   */
  async #walkDirectorySorted(
    realRoot: string,
    dirPath: string,
    relativeDirPrefix: string,
    state: ListWalkState,
  ): Promise<void> {
    if (state.truncated || state.ancestors.has(dirPath)) return;
    state.ancestors.add(dirPath);
    try {
      let entries: readonly LocalDriverDirentLike[];
      try {
        entries = await this.#fs.readdir(dirPath);
      } catch (error) {
        if (isErrnoWithCode(error, ["ENOENT", "ENOTDIR"])) return;
        throw error;
      }

      const walkEntries: WalkEntry[] = [];
      for (const entry of entries) {
        if (entry.name.startsWith(TEMP_FILE_PREFIX) || entry.name.endsWith(META_FILE_SUFFIX)) {
          continue;
        }
        const fullPath = path.join(dirPath, entry.name);

        if (entry.isDirectory()) {
          walkEntries.push({
            kind: "dir",
            sortName: `${entry.name}/`,
            name: entry.name,
            fullPath,
          });
        } else if (entry.isFile()) {
          walkEntries.push({
            kind: "file",
            sortName: entry.name,
            name: entry.name,
            fullPath,
          });
        } else if (entry.isSymbolicLink()) {
          // 忽略逃逸出根目录或悬空的软链接，不报错也不泄露外部文件。
          const linked = await this.#resolveContainedSymlink(realRoot, fullPath);
          if (!linked) continue;
          if (linked.stat.isDirectory()) {
            walkEntries.push({
              kind: "dir",
              sortName: `${entry.name}/`,
              name: entry.name,
              fullPath: linked.path,
            });
          } else if (linked.stat.isFile()) {
            walkEntries.push({
              kind: "file",
              sortName: entry.name,
              name: entry.name,
              fullPath: linked.path,
              resolvedStat: linked.stat,
            });
          }
        }
      }

      walkEntries.sort((a, b) => compareStorageKeys(a.sortName, b.sortName));

      for (const entry of walkEntries) {
        if (state.truncated) return;
        const entryKey =
          relativeDirPrefix === "" ? entry.name : `${relativeDirPrefix}/${entry.name}`;

        if (entry.kind === "dir") {
          const dirPrefix = `${entryKey}/`;
          if (
            state.filterPrefix.length > 0 &&
            !dirPrefix.startsWith(state.filterPrefix) &&
            !state.filterPrefix.startsWith(dirPrefix)
          ) {
            continue;
          }
          if (
            state.after !== undefined &&
            !state.after.startsWith(dirPrefix) &&
            dirPrefix < state.after
          ) {
            continue;
          }
          if (state.delimiter.length > 0 && dirPrefix.startsWith(state.filterPrefix)) {
            const rest = dirPrefix.slice(state.filterPrefix.length);
            const delimiterIndex = rest.indexOf(state.delimiter);
            if (delimiterIndex !== -1) {
              const commonPrefix =
                state.filterPrefix + rest.slice(0, delimiterIndex + state.delimiter.length);
              if (state.lastPrefix === commonPrefix) continue;
              if (state.after !== undefined && commonPrefix <= state.after) continue;
              if (await this.#hasAnyFile(realRoot, entry.fullPath, state.ancestors)) {
                this.#recordPrefix(state, commonPrefix);
              }
              continue;
            }
          }
          await this.#walkDirectorySorted(realRoot, entry.fullPath, entryKey, state);
          continue;
        }

        if (state.filterPrefix.length > 0 && !entryKey.startsWith(state.filterPrefix)) continue;

        if (state.delimiter.length > 0) {
          const rest = entryKey.slice(state.filterPrefix.length);
          const delimiterIndex = rest.indexOf(state.delimiter);
          if (delimiterIndex !== -1) {
            const commonPrefix =
              state.filterPrefix + rest.slice(0, delimiterIndex + state.delimiter.length);
            this.#recordPrefix(state, commonPrefix);
            continue;
          }
        }

        if (state.after !== undefined && entryKey <= state.after) continue;

        let fileStat = entry.resolvedStat;
        if (fileStat === undefined) {
          try {
            fileStat = await this.#fs.stat(entry.fullPath);
          } catch (error) {
            if (isErrnoWithCode(error, ["ENOENT"])) continue;
            throw error;
          }
        }
        if (!fileStat.isFile()) continue;
        this.#recordObject(state, entryKey, fileStat);
      }
    } finally {
      state.ancestors.delete(dirPath);
    }
  }
}
