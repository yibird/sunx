import { DEPENDENCIES_METADATA_KEY } from "./metadata-contract.ts";

/** 预序列化的元数据符号键字面量，避免在每个类声明转换时重复调用 `JSON.stringify`。 */
export const METADATA_KEY_LITERAL = JSON.stringify(DEPENDENCIES_METADATA_KEY);

/** 匹配 TSX 文件扩展名（大小写不敏感）。 */
export const TSX_EXT = /\.tsx$/i;

/**
 * 文件首行（允许前导 UTF-8 BOM 与 `#!...` shebang）为该指令时跳过转换。供不依赖构造参数推断的库源码使用：
 * 发布后它们位于 `node_modules` 本就不会被转换；在 monorepo/源码模式下显式跳过可避免无谓的 AST 解析与常驻内存。
 */
export const TRANSFORM_IGNORE_DIRECTIVE = "// @sunxjs/transform-ignore";

/** 剥离可选前导 UTF-8 BOM 与 `#!...` shebang 后检查是否包含忽略指令。 */
export function hasIgnoreDirective(source: string): boolean {
  let offset = source.startsWith("\uFEFF") ? 1 : 0;
  if (source.startsWith("#!", offset)) {
    const nl = source.indexOf("\n", offset);
    if (nl === -1) return false;
    offset = nl + 1;
  }
  return source.startsWith(TRANSFORM_IGNORE_DIRECTIVE, offset);
}
