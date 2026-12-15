# @sunxjs/cache examples

- `basic.ts`：`CacheModule` + DI、`getOrSet` 回源合并、TTL、rename 失效和 `delByPattern`。
- 示例只使用内置 `MemoryStore`；Redis 等远程 Store 通过 `CacheStore` 适配器接入，核心包不绑定具体客户端。

从仓库根目录运行：

```sh
bun --cwd packages/cache example
```

示例使用 `@Injectable(...)` 声明构造依赖，不需要 `@sunxjs/transform/preload`，也不需要构建插件。
