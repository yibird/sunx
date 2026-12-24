import path from "node:path";
import { isString } from "@sunxjs/core/internal";

/** 原子写入临时文件前缀；列举时会自动忽略，防止在途写入泄露。 */
export const TEMP_FILE_PREFIX = ".sunx-tmp-";

/** 自定义元数据与非默认 `contentType` 的轻量 sidecar 文件后缀；列举时自动排除。 */
export const META_FILE_SUFFIX = ".meta.json";

export function isErrnoWithCode(error: unknown, codes: readonly string[]): boolean {
  if (typeof error !== "object" || error === null || !("code" in error)) return false;
  const code = (error as { code?: unknown }).code;
  return isString(code) && codes.includes(code);
}

/** 判断规范化绝对路径 `candidate` 是否位于 `root` 之内（含等于 `root`）。 */
export function isContainedPath(root: string, candidate: string): boolean {
  const rel = path.relative(root, candidate);
  if (rel === "") return true;
  if (rel === ".." || rel.startsWith(`..${path.sep}`) || path.isAbsolute(rel)) return false;
  return true;
}

/** 基于文件大小与修改时间生成 O(1) 实体标签，避免对大文件做全量哈希 I/O。 */
export function statEtag(size: number, mtimeMs: number): string {
  return `"${size.toString(16)}-${Math.trunc(mtimeMs).toString(16)}"`;
}
