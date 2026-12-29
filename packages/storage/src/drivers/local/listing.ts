import path from "node:path";
import type { StorageObjectMetadata } from "../../contracts.ts";
import { compareStorageKeys } from "../../list.ts";
import { TEMP_FILE_PREFIX, isErrnoWithCode, isContainedPath } from "./paths.ts";
import type {
  SidecarMetadata,
  LocalDriverDirentLike,
  LocalDriverStatsLike,
  LocalDriverFsOps,
  ListWalkState,
  WalkEntry,
} from "./types.ts";

interface DirectoryListingHost {
  readonly fs: LocalDriverFsOps;
  readonly isInternalMetaPath: (realRoot: string, fullPath: string) => boolean;
  readonly buildStatMetadata: (
    key: string,
    size: number,
    mtimeMs: number,
    mtime: Date,
    sidecar?: SidecarMetadata,
  ) => StorageObjectMetadata;
}

export class DirectoryListing {
  constructor(private readonly host: DirectoryListingHost) {}

  /** 安全解析软链接目标；悬空、越界或不可访问时返回 `undefined`（用于列举阶段静默跳过）。 */
  async #resolveContainedSymlink(
    realRoot: string,
    fullPath: string,
  ): Promise<{ readonly path: string; readonly stat: LocalDriverStatsLike } | undefined> {
    let resolved: string;
    try {
      resolved = await this.host.fs.realpath(fullPath);
    } catch {
      return undefined;
    }
    if (!isContainedPath(realRoot, resolved)) return undefined;
    try {
      const resolvedStat = await this.host.fs.stat(resolved);
      return { path: resolved, stat: resolvedStat };
    } catch {
      return undefined;
    }
  }

  /** 若列举前缀包含目录段，直接定位到最深静态目录以跳过无关上层目录扫描；越界软链接视为空结果。 */
  async resolveListStartDir(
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
      if (this.host.isInternalMetaPath(realRoot, next)) {
        return undefined;
      }
      let info: LocalDriverStatsLike;
      try {
        info = await this.host.fs.lstat(next);
      } catch (error) {
        if (isErrnoWithCode(error, ["ENOENT", "ENOTDIR"])) return undefined;
        throw error;
      }
      if (info.isSymbolicLink()) {
        const linked = await this.#resolveContainedSymlink(realRoot, next);
        if (!linked || !linked.stat.isDirectory()) return undefined;
        if (this.host.isInternalMetaPath(realRoot, linked.path)) return undefined;
        current = linked.path;
      } else if (info.isDirectory()) {
        current = next;
      } else {
        return undefined;
      }
    }
    if (this.host.isInternalMetaPath(realRoot, current)) {
      return undefined;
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
      this.host.buildStatMetadata(entryKey, fileStat.size, fileStat.mtimeMs, fileStat.mtime),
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
        entries = await this.host.fs.readdir(dirPath);
      } catch (error) {
        if (isErrnoWithCode(error, ["ENOENT", "ENOTDIR"])) return false;
        throw error;
      }

      const subDirs: string[] = [];
      for (const entry of entries) {
        if (entry.name.startsWith(TEMP_FILE_PREFIX)) {
          continue;
        }
        const fullPath = path.join(dirPath, entry.name);
        if (this.host.isInternalMetaPath(realRoot, fullPath)) {
          continue;
        }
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
  async walkDirectorySorted(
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
        entries = await this.host.fs.readdir(dirPath);
      } catch (error) {
        if (isErrnoWithCode(error, ["ENOENT", "ENOTDIR"])) return;
        throw error;
      }

      const walkEntries: WalkEntry[] = [];
      for (const entry of entries) {
        if (entry.name.startsWith(TEMP_FILE_PREFIX)) {
          continue;
        }
        const fullPath = path.join(dirPath, entry.name);
        if (this.host.isInternalMetaPath(realRoot, fullPath)) {
          continue;
        }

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
          await this.walkDirectorySorted(realRoot, entry.fullPath, entryKey, state);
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
            fileStat = await this.host.fs.stat(entry.fullPath);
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
