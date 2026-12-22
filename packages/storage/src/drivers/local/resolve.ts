import path from "node:path";
import { mkdir, rm, rmdir, unlink } from "node:fs/promises";
import { StorageKeyError } from "../../errors.ts";
import { META_FILE_SUFFIX, isErrnoWithCode, isContainedPath } from "./paths.ts";
import type { LocalDriverStatsLike, LocalDriverFsOps, PreparedPath } from "./types.ts";

interface LocalPathsHost {
  readonly root: string;
  readonly cleanupEmptyDirs: boolean;
  readonly ensureRoot: boolean;
  readonly fs: LocalDriverFsOps;
}

export class LocalPaths {
  constructor(private readonly host: LocalPathsHost) {}

  #realRoot: string | undefined;

  /** 词法校验目标路径必须严格位于根目录内（不能等于根目录自身）。 */
  #resolveLexicalPath(normalizedKey: string): {
    readonly targetPath: string;
    readonly segments: readonly string[];
  } {
    const segments = normalizedKey.split("/");
    const targetPath = path.resolve(this.host.root, ...segments);
    const rel = path.relative(this.host.root, targetPath);
    if (rel === "" || rel === ".." || rel.startsWith(`..${path.sep}`) || path.isAbsolute(rel)) {
      throw new StorageKeyError(`Storage key "${normalizedKey}" escapes root directory.`);
    }
    return { targetPath, segments };
  }

  async resolveTargetStat(prepared: PreparedPath): Promise<LocalDriverStatsLike | undefined> {
    if (prepared.lastStat !== undefined) return prepared.lastStat;
    try {
      return await this.host.fs.stat(prepared.targetPath);
    } catch (error) {
      if (isErrnoWithCode(error, ["ENOENT", "ENOTDIR"])) return undefined;
      throw error;
    }
  }

  async ensureParentDir(prepared: PreparedPath, normalizedKey: string): Promise<string> {
    const parentDir = path.dirname(prepared.targetPath);
    if (prepared.parentConfirmedDir) return parentDir;
    await mkdir(parentDir, { recursive: true });
    // 创建父目录或途经软链接后再次校验真实路径，防范并发软链接替换。
    const realParent = await this.host.fs.realpath(parentDir);
    if (!isContainedPath(prepared.realRoot, realParent)) {
      throw new StorageKeyError(
        `Storage key "${normalizedKey}" escapes root directory via symbolic link.`,
      );
    }
    return realParent;
  }

  async deleteNormalized(normalizedKey: string): Promise<boolean> {
    const prepared = await this.tryPrepareExistingPath(normalizedKey);
    if (!prepared) return false;

    try {
      const entryStat = prepared.lastStat ?? (await this.host.fs.lstat(prepared.targetPath));
      if (entryStat.isDirectory()) return false;
      await unlink(prepared.targetPath);
      await rm(`${prepared.targetPath}${META_FILE_SUFFIX}`, { force: true }).catch(() => undefined);
    } catch (error) {
      if (isErrnoWithCode(error, ["ENOENT", "ENOTDIR"])) return false;
      throw error;
    }

    if (this.host.cleanupEmptyDirs) {
      await this.#cleanupParents(path.dirname(prepared.targetPath), prepared.realRoot);
    }
    return true;
  }

  /** 解析并缓存根目录真实路径；目录尚未创建时不缓存，待创建后再写入缓存。 */
  async resolveRealRoot(createIfMissing: boolean): Promise<string | undefined> {
    if (this.#realRoot !== undefined) {
      return this.#realRoot;
    }
    try {
      const resolved = await this.host.fs.realpath(this.host.root);
      this.#realRoot = resolved;
      return resolved;
    } catch (error) {
      if (createIfMissing && isErrnoWithCode(error, ["ENOENT"]) && this.host.ensureRoot) {
        await mkdir(this.host.root, { recursive: true });
        const resolved = await this.host.fs.realpath(this.host.root);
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
        const info = await this.host.fs.lstat(next);
        if (info.isSymbolicLink()) {
          let resolved: string;
          try {
            resolved = await this.host.fs.realpath(next);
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

  async preparePath(normalizedKey: string, createRootIfMissing: boolean): Promise<PreparedPath> {
    const { segments } = this.#resolveLexicalPath(normalizedKey);
    const realRoot = (await this.resolveRealRoot(createRootIfMissing))!;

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

  async tryPrepareExistingPath(normalizedKey: string): Promise<PreparedPath | undefined> {
    const { segments } = this.#resolveLexicalPath(normalizedKey);
    const realRoot = await this.resolveRealRoot(false);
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
}
