# @sunxjs/schedule examples

- `basic.ts`：Provider 装饰器、`modules: [jobsModule]` 模块级注册、自动 Once、手动触发 Cron/Interval、运行期 `add`/`trigger`/`remove` 和关闭清理。

从仓库根目录运行：

```sh
bun --cwd packages/schedule example
```

示例使用 `@Injectable(...)` 声明构造依赖，不需要 `@sunxjs/transform/preload`，也不需要构建插件。

示例大约 1.5 秒后结束：等待 `@Once(1000)` 自动触发，再手动触发 Cron/Interval，最后停止应用。
