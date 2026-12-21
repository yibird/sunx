# 快速开始

本节将带你使用 `@sunxjs/core` 与 `@sunxjs/http` 搭建并运行你的第一个 Sunx HTTP 应用，并编写一个零端口绑定的端到端测试。

## 环境要求

Sunx 面向 Bun 运行时设计，开始前请确认本地环境满足以下条件：

- **Bun `>= 1.5.0`**：执行 `bun --version` 确认版本。
- **TC39 Stage 3 标准装饰器**：Sunx 完全采用标准装饰器，**不需要** `experimentalDecorators`、`emitDecoratorMetadata` 或 `reflect-metadata`。

:::info 装饰器与 tsconfig.json

如果你的 `tsconfig.json` 中残留了 `"experimentalDecorators": true` 或 `"emitDecoratorMetadata": true`，请将其移除或设为 `false`，否则会导致标准装饰器签名不匹配。

:::

## 创建项目

### 方式一：使用 CLI 脚手架（推荐）

```bash
# 交互式创建包含完整目录、脚本与测试的 Sunx 项目
bunx @sunxjs/cli new cats-api
cd cats-api
bun run dev
```

脚手架选项（如 `--template minimal`、`--transform` 与代码生成命令 `sunx generate`）请参阅 [CLI 脚手架](/guide/start/cli)。

### 方式二：手动初始化

如果你更希望从零组装最小工程：

```bash
mkdir cats-api && cd cats-api
bun init -y
# 安装内核 DI 包与 HTTP 适配包
bun add @sunxjs/core @sunxjs/http
```

## 四个核心文件

下面逐一编写一个最小可运行的 Sunx 应用，包含 Service、Controller、Module 和启动入口 `src/main.ts`。

### 1. `src/app.service.ts`

Service 负责承载业务逻辑。未启用编译期 Transform 时，即使是无构造依赖的类也必须显式标注 `@Injectable()`，表示它明确声明了 0 个依赖：

```ts
// src/app.service.ts
import { Injectable } from "@sunxjs/core";

// 无构造依赖也需要 @Injectable()，显式告知容器依赖列表为空
@Injectable()
export class AppService {
  getHello(): string {
    return "Hello World!";
  }
}
```

### 2. `src/app.controller.ts`

Controller 本身也是标准的 DI Provider。通过 `@Injectable(AppService)` 按构造参数顺序声明依赖，再用 `@Controller("/")` 与 `@Get("/")` 声明路由：

```ts
// src/app.controller.ts
import { Injectable } from "@sunxjs/core";
import { Controller, Get } from "@sunxjs/http";
import { AppService } from "./app.service.ts";

// @Injectable(...) 的参数顺序必须与 constructor 参数顺序一一对应
@Injectable(AppService)
@Controller("/")
export class AppController {
  constructor(private readonly appService: AppService) {}

  // 返回字符串时会自动序列化为 text/plain; charset=utf-8（状态码 200）
  @Get("/")
  getHello(): string {
    return this.appService.getHello();
  }
}
```

:::tip 关于 `@Controller` 注册

在 Sunx 中，控制器直接放入模块的 `providers` 数组即可，`HttpModule.forRoot()` 会自动发现并编译带有 `@Controller` 元数据的类，无需单独配置 `controllers` 数组。更多路由细节见 [控制器](/overview/controllers)。

:::

### 3. `src/app.module.ts`

根模块通过 `imports` 引入 `HttpModule.forRoot()`，并在 `providers` 中注册服务和控制器：

```ts
// src/app.module.ts
import { Module } from "@sunxjs/core";
import { HttpModule } from "@sunxjs/http";
import { AppController } from "./app.controller.ts";
import { AppService } from "./app.service.ts";

@Module({
  // 引入 HTTP 模块；不传参时使用默认配置并自动发现所有控制器
  imports: [HttpModule.forRoot()],
  // 控制器与服务统一作为 Provider 注册
  providers: [AppService, AppController],
})
export class AppModule {}
```

### 4. `src/main.ts`

Sunx 提供两种启动方式：一步到位的 `serve()`，以及支持自定义中间件与优雅停机钩子的 `HttpFactory.create()`。

```ts
// src/main.ts —— 方式 A：一步启动
import { serve } from "@sunxjs/http";
import { AppModule } from "./app.module.ts";

// 内部完成创建容器、初始化单例与启动监听；signals: true 可启用 SIGINT/SIGTERM 停机
const server = await serve(AppModule, { port: 3000, signals: true });
console.log(`Listening on ${server.url}`);
```

```ts
// src/main.ts —— 方式 B：显式控制应用生命周期
import { HttpFactory } from "@sunxjs/http";
import { AppModule } from "./app.module.ts";

// 创建并初始化应用，但不立即绑定端口
const app = await HttpFactory.create(AppModule);
// 注册 SIGINT / SIGTERM 优雅停机钩子（也支持传入 signals 与 onAfterClose）
app.enableShutdownHooks();
// 在 listen() 前可调用 app.use(...) 注册额外全局中间件
const server = await app.listen(3000);
console.log(`Listening on ${server.url}`);
```

| 启动方式 | 返回值 | 适用场景 |
| --- | --- | --- |
| `serve(AppModule, { port, signals?, application? })` | `ListeningHttpServer` | 极简脚本、快速原型，一次调用完成初始化与监听 |
| `HttpFactory.create(AppModule, options?)` | `HttpApp` | 需在监听前调用 `app.use()`、手动配置 `enableShutdownHooks()`、或在测试中使用 `app.inject()` |

## 运行应用

开发时直接借助 Bun 内置的文件监听启动：

```bash
bun --watch src/main.ts
```

访问 `http://localhost:3000/` 即可看到 `Hello World!`。

## 编写零端口测试

借助 `@sunxjs/testing`，无需监听真实 TCP 端口即可直接驱动完整的 DI 容器与 HTTP 中间件管道：

```bash
bun add -d @sunxjs/testing
```

```ts
// test/app.test.ts
import { expect, test } from "bun:test";
import { request, Test } from "@sunxjs/testing";
import { AppModule } from "../src/app.module.ts";

test("GET / returns Hello World!", async () => {
  // await using 会在测试结束时自动调用 app.close() 释放容器资源
  await using app = await Test.createTestingModule({ imports: [AppModule] }).compile();
  // request(app) 走内存分发，不占用任何系统端口
  const res = await request(app).get("/").expect(200);
  expect(res.text).toBe("Hello World!");
});
```

运行 `bun test` 即可完成断言。更多测试工具（如 `overrideProvider`、虚拟时钟与事件录制）见 [测试与契约验证](/reference/testing)。

## 下一步

- [控制器](/overview/controllers)：路由装饰器、输入读取、响应归一化与 `defineController`。
- [提供者](/overview/providers)：三种依赖声明方式、类型化 Token 与自定义 Provider 配方。
- [模块](/overview/modules)：封装边界、`@Module` vs `defineModule` 与动态模块。
- [中间件](/overview/middleware)：洋葱模型、4 种输入形态、类型安全状态与 7 个内建中间件。
