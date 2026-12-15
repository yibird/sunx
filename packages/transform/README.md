# @sunxjs/transform

用 OXC 分析 TypeScript 构造函数，将依赖记录在类上供 `@sunxjs/core` 读取。无需装饰器或 `reflect-metadata`。插件只在加载或构建源码时运行，Core 不引入 OXC。

## 加载源码或测试

从仓库根目录运行下面的命令；在其他应用里请先声明 `@sunxjs/transform` 为开发依赖。

```sh
bun install --frozen-lockfile
bun --preload @sunxjs/transform/preload ./packages/core/examples/main.ts
```

也可以在应用的 `bunfig.toml` 中配置。`bun test` 的 preload 单独配置：

```toml
preload = ["@sunxjs/transform/preload"]
[test]
preload = ["@sunxjs/transform/preload"]
```

## 构建时转换

```ts
import { createTransformPlugin } from "@sunxjs/transform";

await Bun.build({
  entrypoints: ["./src/main.ts"],
  target: "bun",
  plugins: [createTransformPlugin()],
  outdir: "./dist",
});
```

已转换的 JS 不需要消费端再启用 preload。插件默认跳过 `node_modules`；`include` 和 `exclude` 可以用正则限定应用源码。直接使用 `Bun.plugin(createTransformPlugin())` 时，须先注册插件，再加载应用模块。

## v1 协议与边界

- 固定 key 为 `Symbol.for("sunx:deps")`。值是延迟求值的函数，返回 `{ version: 1, dependencies }`；每个描述符都有构造参数的 `index`。
- 支持模块顶层具名类、本地类、普通值导入的类引用、命名空间限定类引用（`Ns.UserRepo`），以及 `Injected<typeof TOKEN>` / `Core.Injected<typeof Ns.TOKEN>` 标记类型（自动识别导入及同文件顶层变量/函数/命名空间 Token 绑定）。接口、`import type` 和其他不可映射为运行时 Token 的参数保留为 `unresolved`，由 Core 在 `init()` 时指出具体参数；可改用 `useFactory` / `inject`。
- 不分析第三方源码，不为类表达式、匿名类、局部类或字段做自动注入，也不推导接口实现。子类若省略构造函数，首版不推断父类的签名；请显式声明构造函数，或使用 `static inject` / `@Injectable` / Factory Provider。无法推断的类不会再阻断模块加载，只在该类真的被解析为 Class Provider 时报告错误。使用普通值导入时，被导入的符号必须确实有运行时导出。
