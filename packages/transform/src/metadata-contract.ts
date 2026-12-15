/**
 * 与 `@sunxjs/core` 共享的构造函数依赖元数据全局符号键名（`Symbol.for("sunx:deps")`）。
 *
 * 为保持 `@sunxjs/transform` 与 `@sunxjs/core` 之间零运行时耦合，此处不直接导入 `@sunxjs/core`，
 * 该常量必须与 `packages/core` 中的 `DEPENDENCIES_METADATA` 保持严格一致。
 */
export const DEPENDENCIES_METADATA_KEY = "sunx:deps";
