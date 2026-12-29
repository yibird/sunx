import { lstat, readdir, realpath, stat } from "node:fs/promises";
import type { StorageObjectMetadata, StoragePresignOptions } from "../../contracts.ts";

export interface SidecarMetadata {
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
  /**
   * 隔离内部元数据目录路径（用于存放 `customMetadata` 与非默认 `contentType`）；
   * 默认在 `<root>/.sunx-meta` 下惰性创建，可配置到 `root` 之外以保持数据目录完全纯净。
   */
  readonly metadataDir?: string;
  /** 可选自定义预签名 URL 回调（例如接入自建签名下载网关）；未配置时 `presign()` 抛出 `StorageCapabilityError`。 */
  readonly presign?: (key: string, options?: StoragePresignOptions) => string | Promise<string>;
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

export const DEFAULT_FS_OPS: LocalDriverFsOps = {
  lstat: (p) => lstat(p),
  realpath: (p) => realpath(p),
  readdir: (p) => readdir(p, { withFileTypes: true }),
  stat: (p) => stat(p),
};

export interface PreparedPath {
  readonly targetPath: string;
  readonly realRoot: string;
  readonly exists: boolean;
  readonly lastStat: LocalDriverStatsLike | undefined;
  readonly parentConfirmedDir: boolean;
}

export interface ListWalkState {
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

export type WalkEntry =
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
