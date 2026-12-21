# CLI 脚手架与开发工具

`@sunxjs/cli` 是一个**零运行时依赖**的命令行工具，支持无需提前安装直接创建新项目、按 Feature-First 规范生成模块代码、运行开发服务器以及打包或编译单文件可执行程序。

## 创建新项目

直接通过 `bunx` 调用即可：

```bash
bunx @sunxjs/cli new my-app
cd my-app
bun run dev
```

这会创建 `my-app/` 目录、生成遵循 Sunx 规范的初始代码、初始化 Git 仓库（若已在 Git 仓库内或传入 `--skip-git` 则跳过），并使用 Bun 安装依赖。

### 常用选项

```bash
# 带 Scope 的包名（在 ./shop 目录创建，package.json name 为 @acme/shop）
bunx @sunxjs/cli new @acme/shop

# 启用 @sunxjs/transform/preload（省略 @Injectable 注解）
bunx @sunxjs/cli new my-app --transform

# 极简模板（仅 @sunxjs/core + @sunxjs/http）
bunx @sunxjs/cli new my-api --template minimal

# 预览将生成的文件，不写入磁盘
bunx @sunxjs/cli new my-app --dry-run

# 指定包管理器、跳过测试与 Git 初始化
bunx @sunxjs/cli new my-app -p pnpm --skip-tests --skip-git
```

### 生成的目录结构（默认 `standard` 模板）

```text
my-app/
├── sunx.config.ts
├── bunfig.toml
├── package.json
├── tsconfig.json
├── .gitignore
├── README.md
├── src/
│   ├── modules/
│   │   └── greetings/
│   │       ├── schemas.ts      # Zod 请求/响应 Schema
│   │       ├── repository.ts   # 私有仓储层
│   │       ├── service.ts      # 领域服务（显式导出）
│   │       ├── controller.ts   # HTTP 控制器
│   │       └── module.ts       # 模块边界组装
│   ├── app.module.ts           # RootModule
│   ├── app.ts                  # buildApp() 工厂（供 main.ts 与测试共用）
│   └── main.ts                 # 启动入口与优雅停机钩子
└── test/
    └── app.e2e.test.ts         # app.inject() 零端口集成测试
```

## 项目内常用命令

生成的项目已将 `@sunxjs/cli` 写入 `devDependencies`，可以直接使用 `sunx`（或 `bunx sunx`）：

### 代码生成：`sunx generate`（别名 `g`）

```bash
sunx g resource orders       # 生成 src/modules/orders/{schemas,repository,service,controller,module}.ts 与 e2e 测试，并自动注册到 src/app.module.ts
sunx g service billing       # 生成服务
sunx g controller webhooks   # 生成控制器
sunx g repository cache      # 生成仓储
sunx g middleware request-id # 生成中间件
sunx g module admin          # 生成模块并注册到 src/app.module.ts
```

常用参数：`--path <dir>`、`--[no-]flat`、`--[no-]spec`、`--[no-]transform`、`--skip-import`、`--dry-run`（`-d`）、`--config`（`-c`）。

### 运行与构建

```bash
sunx dev                     # 等价于 sunx start --watch
sunx start --port 8080       # 直接运行入口文件，无编译步骤
sunx start --watch --debug   # 开启热重启与 Bun Inspector
sunx start --env-file .env.local -- --seed

sunx build                   # 使用 Bun.build 打包至 dist/
sunx build --minify          # 压缩空白与语法（固定保留类名，避免影响 DI）
sunx build --aot --trim      # 使用 Bun 1.5 AOT 编译原生机器码单文件可执行程序并裁剪未导出符号
sunx build --compile --minify --bytecode  # 编译字节码单文件可执行程序
sunx info                    # 打印 OS、Bun、CLI 及已安装 @sunxjs/* 版本
```

## 配置文件：`sunx.config.ts`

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
  start: {
    port: 3000,
    envFile: [".env.local"],
  },
  build: {
    outdir: "dist",
    sourcemap: "linked",
    assets: ["public"],
    // aot: true,  // Bun 1.5 AOT 原生编译（自动蕴含 compile: true，不可与 bytecode 同时开启）
    // trim: true, // 编译前剥离未使用的导出符号
  },
});
```

命令行标志优先级高于配置文件。命令、选项或 Schematic 拼写错误时，CLI 会自动给出近似建议。
