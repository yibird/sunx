# @sunxjs/cli

零运行时依赖的 Sunx CLI：用于快速脚手架创建项目、生成 Feature-First 模块代码、启动开发服务器、打包与编译单文件可执行程序。

## 快速创建项目

无需提前全局安装，直接通过 `bunx` 创建新项目：

```bash
bunx @sunxjs/cli new my-app
cd my-app
bun run dev
```

常用参数：

```bash
bunx @sunxjs/cli new @acme/shop --transform       # 启用 @sunxjs/transform/preload（省略 @Injectable）
bunx @sunxjs/cli new my-api --template minimal    # 极简模板（仅 @sunxjs/core + @sunxjs/http）
bunx @sunxjs/cli new my-app --dry-run             # 预览将创建的文件，不落盘
bunx @sunxjs/cli new my-app -p pnpm --skip-git    # 指定包管理器并跳过 git init
```

## 项目内命令

脚手架生成的项目已将 `@sunxjs/cli` 加入 `devDependencies`，可直接通过 `sunx`（或 `bunx sunx`）执行：

| 命令 | 说明 |
|---|---|
| `sunx new <name>` (`n`) | 创建新项目（支持 `standard` / `minimal`、`--transform`） |
| `sunx generate <schematic> <name>` (`g`) | 生成 `resource` / `module` / `controller` / `service` / `repository` / `middleware` 并自动注册模块 |
| `sunx start` / `sunx dev` | 直接用 Bun 运行入口文件（`--watch` / `--hot` / `--debug` / `--port` / `--env-file`） |
| `sunx build` | 使用 `Bun.build` 打包至 `dist/`，支持 Bun 1.5 `--aot --trim` 原生机器码编译或 `--compile --minify --bytecode` 单文件打包 |
| `sunx info` (`i`) | 打印操作系统、Bun、CLI 及当前项目已安装的 `@sunxjs/*` 版本 |

## 配置文件 `sunx.config.ts`

```ts
import { defineConfig } from "@sunxjs/cli";

export default defineConfig({
  sourceRoot: "src",
  entryFile: "main",
  transform: false,
  generate: {
    flat: false,
    spec: true,
  },
  build: {
    outdir: "dist",
    sourcemap: "linked",
    assets: ["public"],
    // aot: true,  // Bun 1.5 AOT 原生编译（自动开启单文件可执行输出）
    // trim: true, // 编译前裁剪未使用的导出符号
  },
});
```

## 错误契约

所有 CLI 异常均继承自 `CliError`（含 `CliUsageError`、`CliConfigError`、`CliScaffoldError`），调用方可通过 `instanceof` 分类判断。
