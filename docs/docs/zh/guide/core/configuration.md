# 配置管理

生产环境最令人头疼的故障之一，就是“代码在本地一切正常，发到线上半小时后某个冷门接口触发时才发现少配了一个环境变量”；另一个常见痛点则是到处散落弱类型的 `config.get("http.timeoutMs", 15_000)`——键名拼错无法在编译期发现，默认值也要在多个业务文件里重复写。

`@sunx/core` 内置了一套零第三方依赖的**强类型配置系统**：

- **强类型 `Config<T>` 类**：既是运行时 DI Token，又是 TypeScript 类型；配合派生类 `class AppConfig extends Config<AppConfigValues> {}`，在构造函数注入和 `forRootAsync({ inject: [AppConfig] })` 中全程保持完整类型推导。
- **零样板读取**：通过 `config.values.http.timeoutMs` 直接属性访问（任意嵌套深度），或使用编译期校验路径的 `config.get("http.timeoutMs")` / `config.getOrThrow("redis.url")`——拼错路径当场报 TypeScript 错误。
- **随处可读、全局内置**：在 `createApp(..., { config })` 传入配置或 `as: AppConfig` 后，`Config` 与 `AppConfig` 自动作为内建 Token 对全部模块可见，无需在每个业务模块重复 `imports`。
- **多环境叠加 + 启动期校验**：公共配置文件 → 环境专属文件（如 `config.production.json`）→ 环境变量（最高优先级）→ `schema` 校验与默认值补齐，缺键或类型错误在启动期直接拦截。

## 定义强类型 `AppConfig`（推荐模式）

参考「Schema 声明默认值 + 派生类作为唯一 Token」的做法：把所有默认值与类型收敛在 `src/config.ts` 中，业务代码不再需要手写字符串键和分散的回退值。

```ts
// src/config.ts
import { Config } from "@sunx/core";
import { z } from "zod";

export const appConfigSchema = z.object({
  app: z
    .object({
      name: z.string().default("sunx-app"),
      env: z.enum(["development", "staging", "production"]).default("development"),
    })
    .default({}),
  http: z
    .object({
      hostname: z.string().default("0.0.0.0"),
      port: z.coerce.number().int().min(1).max(65535).default(3000),
      prefix: z.string().default("/api/v1"),
      timeoutMs: z.coerce.number().int().positive().default(15_000),
    })
    .default({}),
  database: z.object({
    url: z.string().url("database.url must be a valid connection URL"),
    pool: z
      .object({
        max: z.coerce.number().int().min(1).max(200).default(20),
      })
      .default({}),
  }),
  redis: z
    .object({
      url: z.string().optional(),
    })
    .default({}),
});

export type AppConfigValues = z.infer<typeof appConfigSchema>;

/** 强类型配置类：既是运行时 DI Token，也是构造函数参数与 forRootAsync 工厂的精确类型。 */
export class AppConfig extends Config<AppConfigValues> {}
```

:::tip 为什么推荐声明 `class AppConfig extends Config<AppConfigValues> {}`？

1. **直接适配 `@sunx/transform`**：普通非泛型类可直接写在构造函数 `constructor(private readonly config: AppConfig)` 中，无需 `@Injectable` 或 `Injected<typeof ...>` 包装。
2. **`forRootAsync` 工厂完整保留类型**：`inject: [AppConfig]` 会把工厂参数精确推导为 `AppConfig`（而非泛化的 `Config<Record<string, unknown>>`），让 `config.values.http.timeoutMs` 与 `config.get("http.timeoutMs")` 享有完整自动补全与编译期检查。
3. **兼容基础库**：当配置以 `as: AppConfig` 或 `new AppConfig(values)` 注册时，`@sunx/core` 会把**同一个实例**同时绑定到 `AppConfig` 和基类 `Config`，只认识基类 `Config` 的通用库也能无缝注入。

:::

## `Config<T>` 读取 API

`Config<T>` 只有三个精简成员：

```ts
export class Config<T extends object = Record<string, unknown>> {
  readonly values: T;
  get(keyOrPath): /* 按 T 精确推导，支持顶层键与 2~3 段点分路径 */;
  getOrThrow(keyOrPath): /* 同上，并收窄为 NonNullable，缺失或 null 抛 ConfigError */;
}
```

- **`config.values`**：完整的已校验配置对象，最适合直接属性访问（如 `config.values.http.timeoutMs`）、对象解构或访问超过 3 层的深层嵌套字段。
- **`config.get(path)`**：支持顶层键与 2~3 段点分路径（如 `"http.port"`、`"database.pool.max"`）。路径和返回类型都在**编译期按 `T` 校验**——写错字段名（如 `config.get("http.timoutMs")`）会直接触发 TypeScript 编译错误；若顶层存在字面量含点键（如 `"a.b"`），优先读取该顶层键。内部严格使用 `Object.hasOwn()`，绝不沿原型链查找。
- **`config.getOrThrow(path)`**：用于校验声明为可选或可空的字段在运行时确实有值（将返回类型收窄为 `NonNullable<...>`）；仅当值为 `undefined` 或 `null` 时抛出 `ConfigError`（`SWC2017`），`false`、`0`、`""` 会原样保留。

```ts
import { AppConfig } from "./config.ts";

export class MailClient {
  constructor(private readonly config: AppConfig) {}

  connect() {
    // 1. 直接属性访问（推荐，任意深度且零字符串开销）
    const { hostname, port, timeoutMs } = this.config.values.http;

    // 2. 编译期校验的点分路径读取（返回 number）
    const maxPool = this.config.get("database.pool.max");

    // 3. 收窄可选字段为非空 string，未设置时抛出 ConfigError (SWC2017)
    const redisUrl = this.config.getOrThrow("redis.url");

    return { hostname, port, timeoutMs, maxPool, redisUrl };
  }
}
```

在单元测试中，无需落盘文件，直接 `new AppConfig(...)` 构造内存强类型配置即可：

```ts
import { createApp } from "@sunx/core";
import { AppConfig } from "./config.ts";

const app = createApp(RootModule, {
  config: new AppConfig({
    app: { name: "test", env: "development" },
    http: { hostname: "127.0.0.1", port: 3000, prefix: "/api", timeoutMs: 5_000 },
    database: { url: "postgres://localhost/test", pool: { max: 5 } },
    redis: { url: undefined },
  }),
});
```

## `loadConfig()` 多环境文件加载与深度合并

`loadConfig()` 会按确定性顺序扫描指定目录（默认 `process.cwd()`），把命中的配置对象逐层合并，并返回强类型的 `loaded.config`：

```text
1. config.{json,yaml,yml,js,mjs,cjs,ts,mts,cts}           （基础公共配置）
2. config.<env1>.{json,yaml,yml,js,mjs,cjs,ts,mts,cts}    （第 1 个激活环境覆盖）
3. config.<env2>.{json,yaml,yml,js,mjs,cjs,ts,mts,cts}    （第 2 个激活环境覆盖，如有多个）
4. 环境变量叠加（启用 `env` 选项时，最高优先级）
5. `schema` 启动期校验与默认值/类型转换
6. 使用 `as`（默认 `Config`）封装为 `loaded.config` 实例
```

### 扩展名优先级与格式支持

默认扫描顺序由导出常量 `CONFIG_EXTENSIONS` 固定：

1. **JSON**：`.json`（自动剥离 UTF-8 BOM）
2. **YAML**：`.yaml`、`.yml`（直接使用 Bun 内置 `Bun.YAML`，零第三方依赖）
3. **JS / TS 模块**：`.js`、`.mjs`、`.cjs`、`.ts`、`.mts`、`.cts`

对于 JS / TS 配置文件，导出查找按优先级依次为 `export default` → `export const config` → 模块命名空间对象。如果导出的是一个**函数（支持 `async`）**，加载器会自动以 `{ environment }` 作为参数调用它：

```ts
// config/config.production.ts
export default async ({ environment }: { environment: readonly string[] }) => ({
  app: { env: "production" },
  http: {
    port: 8080,
    timeoutMs: 15_000,
  },
});
```

### 深度合并与环境名规则

- **普通对象递归合并**：后加载文件只覆盖同名子键，保留前文件的其他兄弟键。
- **数组与非普通对象整体替换**：数组、标量以及 `Date`、`RegExp`、`Map`、`Set`、`URL`、类实例等由后加载值整体替换，不会错误展开成 `{}`。
- **环境名安全校验**：`environment` 可以传单个字符串（`"production"`）或按优先级排列的数组（`["production", "eu-west"]`，自动去重），每个名称仅允许字母、数字、`_` 和 `-`（`/^[A-Za-z0-9_-]+$/`），防止路径穿越。

```ts
import { loadConfig } from "@sunx/core";
import { AppConfig, appConfigSchema } from "./config.ts";

const loaded = await loadConfig({
  directory: "./config",
  environment: ["production", "cn-east"],
  env: { prefix: "APP_", coerce: true },
  schema: appConfigSchema,
  as: AppConfig,
});

console.log(loaded.sources);                  // 实际命中的文件绝对路径列表
console.log(loaded.environment);              // ["production", "cn-east"]
console.log(loaded.values.http.port);         // number（完整类型推导）
console.log(loaded.config.get("http.port"));  // AppConfig 实例
```

## 容错模式（`optional: true`）与环境变量叠加（`env` / `loadEnvConfig()`）

在 Docker / Kubernetes 等容器环境中，通常不打包本地配置文件，而是全部通过环境变量注入配置。

- **默认严格模式**：如果配置目录不存在，或者目录中未找到任何匹配文件，`loadConfig()` 会抛出 `ConfigError`（`SWC2017`）。
- **`optional: true`**：允许配置目录缺失或目录内零文件，此时以 `{}` 起步。
- **`env: true | ConfigEnvOptions`**：自动调用 `loadEnvConfig()`，将环境变量叠加在配置文件之上；**启用 `env` 时自动允许零配置文件**（若指定的 `directory` 目录本身不存在，仍需同时设置 `optional: true`）。

### `ConfigEnvOptions` 全部选项

| 选项 | 默认值 | 说明 |
|---|---|---|
| `prefix` | `""` | 仅读取并剥离指定前缀的环境变量（强烈建议生产设置如 `"APP_"`，避免把 `PATH`/`HOME` 等系统变量混入配置） |
| `separator` | `"__"` | 嵌套路径分隔符：例如 `APP_DATABASE__POOL__MAX` → `database.pool.max`；设为 `""` 禁用拆分 |
| `lowercase` | `true` | 是否把拆分后的键段统一转为小写 |
| `coerce` | `false` | 设为 `true` 时，将 `"true"`/`"false"` 转为布尔，将安全有限十进制数字字符串转为 `number`（保留 `"00123"` 前导零编号与超大整数为字符串） |
| `source` | `process.env` | 自定义环境变量字典（非常适合单元测试注入模拟变量） |
| `parseKey` | `undefined` | 自定义键名映射函数 `(key: string) => readonly string[] | undefined`（在剥离 `prefix` 后调用；返回 `undefined` 或空数组则跳过） |

也可以脱离文件单独调用 `loadEnvConfig()`：

```ts
import { loadEnvConfig } from "@sunx/core";

const envValues = loadEnvConfig({
  prefix: "APP_",
  separator: "__",
  lowercase: true,
  coerce: true,
  source: {
    APP_HTTP__PORT: "8080",
    APP_HTTP__DEBUG: "false",
    APP_ORDER__PREFIX: "0042", // 前导零不会被误转成数字 42，保留为字符串 "0042"
    UNRELATED_VAR: "ignored",
  },
});
// 结果：{ http: { port: 8080, debug: false }, order: { prefix: "0042" } }
```

:::info 内置原型污染防护

无论是 JSON/YAML/JS 配置文件、环境变量键路径，还是 `schema` 校验返回的新对象，只要任意层级出现 `"__proto__"`、`"prototype"` 或 `"constructor"` 键名，`@sunx/core` 都会立即拒绝并抛出 `ConfigError`（`SWC2017`）。

:::

## 启动期 `schema` 校验

`loadConfig()` 的 `schema` 选项在**所有文件与环境变量合并完成后**执行，支持两种校验形态且对 `@sunx/core` **零第三方依赖**：

1. **Standard Schema v1 对象**：直接传入 **Zod**、**Valibot**、**ArkType** 等任何遵循 Standard Schema v1 规范的 Schema。
2. **自定义校验函数**：`(value: unknown) => Output | void | Promise<Output | void>`，支持同步或异步校验。

如果校验器返回了一个**普通对象**（例如 Zod 补全了 `.default(...)` 并完成了 `z.coerce.number()` 类型转换），该对象会直接成为 `loaded.values` 与 `loaded.config.values` 的最终类型与值！

校验失败时，`loadConfig()` 会把所有问题按字段路径汇总后抛出 `ConfigError`（`SWC2017`）：

```text
ConfigError: Configuration validation failed: database.url: database.url must be a valid connection URL; http.port: Too big: expected number to be <=65535
```

## 将配置接入应用与 `forRootAsync()`

有两种常见接入方式，两者都会自动把 `Config` 与 `AppConfig` 全局注册到容器中：

- **托管加载**：直接把 `ConfigLoadOptions`（含 `schema` 与 `as: AppConfig`）传给 `createApp(RootModule, { config: { ... } })` 或 `HttpFactory.create(RootModule, { config: { ... } })`，在 `app.init()` 第一步自动加载。
- **预加载共享**（推荐生产使用）：先在 `src/main.ts` 调用 `const { config } = await loadConfig({ ..., schema: appConfigSchema, as: AppConfig })`，用 `config.values` 初始化外部 `StructuredLogger`，再把 `config` 传给 `HttpFactory.create(RootModule, { logger, config })`，避免读两次盘。

随后，所有基础设施包都通过 `forRootAsync({ inject: [AppConfig], useFactory })` 以强类型方式读取配置：

```ts
import { defineModule } from "@sunx/core";
import { CacheModule } from "@sunx/cache";
import { HttpModule } from "@sunx/http";
import { AppConfig } from "./config.ts";
import { OrdersModule } from "./modules/orders/module.ts";

export const RootModule = defineModule({
  name: "RootModule",
  imports: [
    OrdersModule,
    CacheModule.forRootAsync({
      inject: [AppConfig],
      useFactory: (config: AppConfig) => ({
        local: {
          maxEntries: 10_000,
          defaultTtl: 60_000,
        },
        namespace: config.values.app.name,
      }),
    }),
    HttpModule.forRootAsync({
      inject: [AppConfig],
      useFactory: (config: AppConfig) => ({
        prefix: config.values.http.prefix,
        timeout: config.values.http.timeoutMs,
        server: {
          hostname: config.values.http.hostname,
          port: config.values.http.port,
        },
      }),
    }),
  ],
});
```

### 完整可运行 Demo：环境变量覆盖 + 启动校验 + 强类型注入

把下面代码保存为 `demo-config.ts`，直接执行 `APP_HTTP__PORT=9090 bun run demo-config.ts` 即可运行：

```ts
// demo-config.ts
import { Config, createApp, defineModule, Injectable, loadConfig } from "@sunx/core";

interface DemoValues {
  readonly http: {
    readonly host: string;
    readonly port: number;
  };
}

class DemoConfig extends Config<DemoValues> {}

const loaded = await loadConfig({
  directory: "./config",
  optional: true, // 没有 config 目录或文件也能正常启动
  env: {
    prefix: "APP_",
    separator: "__",
    coerce: true, // 自动把 "9090" 转成数字 9090
  },
  schema: (raw): DemoValues => {
    const http = (raw as { http?: { host?: string; port?: number } }).http ?? {};
    const port = http.port ?? 3000;
    if (typeof port !== "number" || port < 1 || port > 65535) {
      throw new Error("http.port 必须是 1~65535 的整数");
    }
    return {
      http: { host: http.host ?? "127.0.0.1", port },
    };
  },
  as: DemoConfig,
});

@Injectable(DemoConfig)
class BannerService {
  constructor(private readonly config: DemoConfig) {}
  print() {
    const { host, port } = this.config.values.http;
    console.log(`服务将监听在 http://${host}:${port}`);
  }
}

const app = createApp(defineModule({ name: "App", providers: [BannerService] }), {
  config: loaded.config,
});
await app.init();
app.get(BannerService).print(); // 传入 APP_HTTP__PORT=9090 时输出 http://127.0.0.1:9090
await app.close();
```

## 下一步

- 了解全框架唯一日志出口与子 Logger 上下文：[日志系统 (Logger)](/guide/core/logger)
- 探索进程内事件解耦与依赖诊断：[事件总线 (EventBus)](/guide/core/event-bus) · [依赖诊断与错误体系](/guide/core/diagnostics)
- 查看各功能模块的 `forRootAsync` 统一约定：[模块集成统一约定](/infra/overview)
