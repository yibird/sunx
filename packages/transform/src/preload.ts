/**
 * Bun 预加载入口：通过 `bun --preload @sunxjs/transform/preload` 或 `bunfig.toml` 中的
 * `preload = ["@sunxjs/transform/preload"]` 自动注册构造函数依赖元数据转换插件。
 */
import { createTransformPlugin } from "./transform.ts";

Bun.plugin(createTransformPlugin());
