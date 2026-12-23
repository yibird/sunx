# 动态模块 (Dynamic Modules)

静态模块（`defineModule()` 和 `@Module()`）适合结构固定的业务域；但基础设施模块（数据库、邮件、短信、缓存、第三方 SDK 客户端）通常需要根据**外部参数**或**容器内已解析的 `Config` / `AppConfig`** 来动态装配 Provider。`@sunxjs/core` 用简洁的 `DynamicModule` 契约与 `AsyncModuleConfig` 泛型支持标准的 `forRoot()` / `forRootAsync()` 模式。

基础模块定义与可见性规则请参阅 [模块可见性与边界](/guide/core/modules-and-di)；强类型配置集成请参阅 [配置管理](/guide/core/configuration)。

## `DynamicModule` 契约

`DynamicModule` 扩展自 `ModuleDefinition`，只需额外指定一个基础定义 `module`（以及可选的 `rootToken` 单根保护）：

```ts
export interface DynamicModule extends ModuleDefinition {
  /** 基础模块定义（defineModule 对象或 @Module 类，不能是另一个 DynamicModule） */
  readonly module: ModuleInput;
  /** 可选：同一应用依赖图只允许一个对象注册此根 Token；重复导入同一对象不受影响 */
  readonly rootToken?: InjectionToken;
  readonly name?: string;
  readonly imports?: readonly ModuleInput[];
  readonly providers?: readonly ProviderLike[];
  readonly exports?: readonly ModuleExport[];
}
```

| 字段 | 类型 | 必填 | 合并与校验语义 |
| --- | --- | --- | --- |
| `module` | `ModuleInput` | 是 | 基础模块对象或 `@Module` 类；不能再指向另一个 `DynamicModule`，否则抛 `ModuleDefinitionError` |
| `rootToken` | `InjectionToken` | 否 | 单根注册防冲突护栏；非法 Token 或不同对象重复使用同一 `rootToken` 会抛 `ModuleDefinitionError` |
| `name` | `string` | 否 | 诊断显示名；省略时自动继承基础 `module` 的名称 |
| `imports` | `readonly ModuleInput[]` | 否 | 与基础模块合并（先 `base.imports`，再当前 `imports`） |
| `providers` | `readonly ProviderLike[]` | 否 | 与基础模块合并（先 `base.providers`，再当前 `providers`） |
| `exports` | `readonly ModuleExport[]` | 否 | 与基础模块合并（先 `base.exports`，再当前 `exports`） |

:::tip 测试中替换基础模块会同时命中动态实例

使用 `createApp(RootModule, { moduleOverrides: [{ target: SmsBaseModule, replacement: FakeSmsModule }] })` 或 `@sunxjs/testing` 的 `overrideModule()` 时，如果动态模块的 `.module` 字段指向 `target`，编译器也会一并替换为 `replacement`。

:::

## 对象引用去重与 `rootToken` 单根保护

理解这两条规则能避免动态模块最常见的重复初始化陷阱：

### 1. 去重依据是“对象引用身份”

`ModuleCompiler` 按模块对象引用本身缓存编译结果：

- **同一对象引用导入多次**：只会编译一次，并共享内部单例。
- **两次调用 `forRoot()`**：每次调用都会返回一个**全新的对象引用**，因此两份实例彼此完全隔离（内部单例、配置与可见性互不干扰）。

### 2. `rootToken` 防止不同分支误配两次

对于全局唯一的基础设施模块（例如全应用应共享同一份配额或连接的 `SmsModule`），在返回的 `DynamicModule` 上声明 `rootToken`：

- 若两个模块导入了**同一个**已配置对象常量（`const AppSmsModule = SmsModule.forRoot(...)`），编译期直接命中引用缓存，**安全共享**。
- 若两个不同分支各自调用了 `SmsModule.forRoot(...)` 产生两个不同对象，编译器立即抛出 `ModuleDefinitionError`：
  `Duplicate forRoot registration for <token>. Import the same configured module object instead.`

```ts
// ✅ 正确：导出共享常量，多处导入同一对象引用
export const AppSmsModule = SmsModule.forRoot({
  apiKey: "sk_live_xxx",
  senderId: "SUNX",
});

// FeatureAModule 与 FeatureBModule 都导入 AppSmsModule → 只编译一次、共享同一客户端

// ❌ 错误（声明了 rootToken 时）：在两个模块里各自调用 forRoot()
// FeatureAModule: imports: [SmsModule.forRoot({ apiKey: "key-a", senderId: "A" })]
// FeatureBModule: imports: [SmsModule.forRoot({ apiKey: "key-b", senderId: "B" })]
// → app.init() 抛出 ModuleDefinitionError: Duplicate forRoot registration ...
```

:::info 何时应该省略 `rootToken`？

只有当你**刻意设计多实例模块**（例如允许业务同时接入主库与只读分析库两个完全隔离的客户端，并由调用方各自通过独立 Token 或模块边界使用）时，才省略 `rootToken`。

:::

## 分步编写指南：实现 `SmsModule`（`forRoot` / `forRootAsync`）

下面通过一个完整、可直接运行的短信 SDK 客户端模块，演示如何同时支持同步 `forRoot()` 与异步 `forRootAsync()`。

### 第 1 步：定义选项、类型化 Token 与客户端接口

```ts
// src/features/sms/sms.tokens.ts
import { createToken, type Disposable } from "@sunxjs/core";

export interface SmsOptions {
  readonly apiKey: string;
  readonly senderId: string;
  readonly endpoint?: string;
}

export interface SmsClient extends Disposable {
  send(phone: string, message: string): Promise<{ readonly messageId: string }>;
}

/** 内部单根保护 Token，防止同一个应用内误注册两套冲突配置 */
export const SMS_ROOT = createToken("sms:root");
/** 模块内部使用的配置 Token（通常不必对外导出） */
export const SMS_OPTIONS = createToken<SmsOptions>("sms:options");
/** 对外暴露的客户端 Token */
export const SMS_CLIENT = createToken<SmsClient>("sms:client");
```

### 第 2 步：提取共享基础模块与客户端工厂

把 `SMS_CLIENT` 的构造逻辑沉淀为单一 `provideFactory()`，避免在 `forRoot()` 与 `forRootAsync()` 里重复书写：

```ts
// src/features/sms/sms.client.ts
import { LOGGER, provideFactory, type Logger } from "@sunxjs/core";
import { SMS_CLIENT, SMS_OPTIONS, type SmsClient, type SmsOptions } from "./sms.tokens.ts";

function normalizeOptions(options: SmsOptions): Required<SmsOptions> {
  if (!options.apiKey.trim()) {
    throw new Error("SmsModule requires a non-empty apiKey.");
  }
  return {
    apiKey: options.apiKey,
    senderId: options.senderId,
    endpoint: options.endpoint ?? "https://sms.example.com/v1/send",
  };
}

export const smsClientProvider = provideFactory({
  provide: SMS_CLIENT,
  inject: [SMS_OPTIONS, LOGGER],
  useFactory: async (rawOptions: SmsOptions, logger: Logger): Promise<SmsClient> => {
    const cfg = normalizeOptions(rawOptions);
    const controller = new AbortController();

    return {
      async send(phone: string, message: string) {
        logger.debug("Sending SMS", { senderId: cfg.senderId, phone });
        const res = await fetch(cfg.endpoint, {
          method: "POST",
          signal: controller.signal,
          headers: {
            "content-type": "application/json",
            authorization: `Bearer ${cfg.apiKey}`,
          },
          body: JSON.stringify({ from: cfg.senderId, to: phone, text: message }),
        });
        if (!res.ok) throw new Error(`SMS gateway returned ${res.status}`);
        return (await res.json()) as { readonly messageId: string };
      },
      dispose() {
        // 容器关闭或启动失败回滚时自动中止尚未结束的请求
        controller.abort();
      },
    };
  },
});
```

### 第 3 步：实现 `forRoot()` 与 `forRootAsync()`

`AsyncModuleConfig<Options, D>` 是 `@sunxjs/core` 提供给所有基础设施模块的共享泛型：

```ts
export interface AsyncModuleConfig<Options, D extends readonly ProviderDependency[] = readonly []> {
  /** 工厂依赖所在的模块列表 */
  readonly imports?: readonly ModuleInput[];
  /** 按位置注入工厂的依赖数组（支持 { token, optional: true }） */
  readonly inject?: D;
  /** 同步或异步返回配置对象；参数类型从 D 自动推导 */
  readonly useFactory: (...dependencies: ResolvedDependencies<D>) => Options | Promise<Options>;
}
```

完整模块实现如下：

```ts
// src/features/sms/sms.module.ts
import {
  defineModule,
  type AsyncModuleConfig,
  type DynamicModule,
  type ProviderDependency,
} from "@sunxjs/core";
import { smsClientProvider } from "./sms.client.ts";
import { SMS_CLIENT, SMS_OPTIONS, SMS_ROOT, type SmsOptions } from "./sms.tokens.ts";

/** 基础定义仅声明模块名；也可放共享的固定 providers / exports */
const SmsBaseModule = defineModule({
  name: "SmsModule",
});

export const SmsModule = {
  /** 同步静态配置：适合硬编码测试配置或启动脚本已提前加载的参数 */
  forRoot(options: SmsOptions): DynamicModule {
    return {
      module: SmsBaseModule,
      rootToken: SMS_ROOT,
      providers: [
        // 外部传入的纯配置对象使用 useValue
        { provide: SMS_OPTIONS, useValue: options },
        smsClientProvider,
      ],
      exports: [SMS_CLIENT],
    };
  },

  /** 异步动态配置：可注入 AppConfig / Config 或其他导入模块的 Provider（含可选依赖） */
  forRootAsync<const D extends readonly ProviderDependency[] = readonly []>(
    options: AsyncModuleConfig<SmsOptions, D>,
  ): DynamicModule {
    return {
      module: SmsBaseModule,
      rootToken: SMS_ROOT,
      imports: options.imports ?? [],
      providers: [
        {
          provide: SMS_OPTIONS,
          inject: options.inject ?? [],
          useFactory: options.useFactory,
        },
        smsClientProvider,
      ],
      exports: [SMS_CLIENT],
    };
  },
} as const;
```

### 第 4 步：与强类型 `AppConfig`（`Config` 子类）集成

当应用在 `createApp(..., { config })` 中注册了 `AppConfig extends Config<AppConfigValues>` 后，它会自动作为全局内建 Token 对所有模块可见——因此在 `forRootAsync()` 中无需额外 `imports` 配置模块，即可获得端到端类型推导：

```ts
// src/app.module.ts
import { Config, createApp, defineModule, Injectable } from "@sunxjs/core";
import { z } from "zod";
import { SMS_CLIENT, SmsModule, type SmsClient } from "./features/sms/index.ts";

const envSchema = z.object({
  sms: z.object({
    apiKey: z.string().min(1),
    senderId: z.string().default("SUNX"),
  }),
});

export class AppConfig extends Config<z.infer<typeof envSchema>> {}

// 先保存为模块级常量，确保全应用共享同一动态模块引用
export const AppSmsModule = SmsModule.forRootAsync({
  inject: [AppConfig],
  // config 自动推导为 AppConfig，无需手工标注类型
  useFactory: (config) => ({
    apiKey: config.values.sms.apiKey,
    senderId: config.values.sms.senderId,
  }),
});

@Injectable(SMS_CLIENT)
class AuthNotifier {
  constructor(private readonly sms: SmsClient) {}

  sendOtp(phone: string, code: string) {
    return this.sms.send(phone, `Your code is ${code}`);
  }
}

export const RootModule = defineModule({
  name: "RootModule",
  imports: [AppSmsModule],
  providers: [AuthNotifier],
});

const app = createApp(RootModule, {
  config: {
    schema: envSchema,
    as: AppConfig,
    // 读取 APP_SMS__API_KEY / APP_SMS__SENDER_ID 并映射为 { sms: { apiKey, senderId } }
    env: {
      prefix: "APP_",
      separator: "__",
      lowercase: true,
      coerce: true,
    },
  },
});

await app.init();
```

:::tip 命名与风格选择

`SmsModule` 既可以像上例一样写成普通 `const` 对象，也可以写成带静态方法 `static forRoot()` / `static forRootAsync()` 的类（两者在运行时与类型系统上完全等价）。记得在 `exports` 中**只暴露消费方需要的 Token**（如 `SMS_CLIENT`），把 `SMS_OPTIONS` 与内部辅助对象保留在模块私有边界内。

:::

## 下一步

- 掌握强类型 `Config<T>`、多环境文件合并与校验：[配置管理](/guide/core/configuration)
- 理解模块可见性、整体再导出与依赖声明优先级：[模块可见性与边界](/guide/core/modules-and-di)
- 深入了解 `useFactory` 与异步启动回滚：[异步提供者](/guide/core/async-providers)
