---
title: 快速开始与模块配置
---

# 快速开始与模块配置

`@sunxjs/email` 提供三种接入方式：**静态 DI 模块 `EmailModule.forRoot()`**、**异步 DI 工厂 `EmailModule.forRootAsync()`**，以及**无容器独立工厂 `createMailer()`**。三者共享同一套急切配置校验逻辑，所有非法配置都会在初始化阶段立刻抛出 `EmailConfigurationError`。

## 安装

```bash
bun add @sunxjs/core @sunxjs/email

# 使用 SMTP 传输器时按需安装
# bun add nodemailer
```

---

## 1. 5 分钟独立体验（`createMailer`）

在脚本、CLI 或单元测试中，可以直接调用 `createMailer()`。省略 `transport` 时会自动创建并托管一个 `MemoryEmailTransport`；`Mailer` 实现了标准异步释放协议 `[Symbol.asyncDispose]()`，配合 `await using` 即可在作用域结束时自动调用 `close()`：

```ts
// quick-start.ts — 运行命令：bun run quick-start.ts
import { createMailer, LogEmailTransport } from "@sunxjs/email";

await using mailer = createMailer({
  from: { name: "Sunx 团队", address: "no-reply@example.com" },
  replyTo: "support@example.com",
  transport: new LogEmailTransport({ level: "info" }),
  ownsTransport: true,
});

const result = await mailer.send({
  to: "ada@example.com",
  subject: "欢迎使用 @sunxjs/email",
  text: "您的账号已就绪。",
  html: "<p>您的账号已就绪。</p>",
});

console.log("发送成功:", result);
```

:::tip 强类型模板推导

直接向 `createMailer({ templates: { ... } })` 传入模板映射时，`Mailer<Templates>` 会自动推导模板名与每个模板的入参类型，在调用 `mailer.sendTemplate(name, data, message)` 时获得编译期类型提示与校验。

:::

---

## 2. 静态模块接入：`EmailModule.forRoot()`

当邮件配置在应用启动前即可确定时，使用 `EmailModule.forRoot()` 将 `Mailer` 注册为 `@sunxjs/core` Provider：

- 调用 `forRoot()` 时**单次急切校验并规范化**所有配置；
- 自动注入 Core `LOGGER`，并由 `Mailer` 通过 `packageLogger(logger, "email")` 单次包装（若传入未指定 `logger` 的 `LogEmailTransport`，也会自动继承该包级 Logger）；
- 自动接入 Core 的 `onApplicationShutdown()` 与 `onModuleDestroy()` 钩子，在应用停机或启动回滚时等待在途发送完成并幂等释放受管传输器；
- 可选设置 `global: true` 注册为受控全局模块（默认 `false`），使业务模块无需重复导入 `emailModule`。

```ts
// app-for-root.ts — 运行命令：bun run app-for-root.ts
import { createApp, createLogger, defineModule, Injectable } from "@sunxjs/core";
import { EmailModule, escapeHtml, Mailer, MemoryEmailTransport } from "@sunxjs/email";

interface WelcomeData {
  readonly name: string;
}

@Injectable(Mailer)
class WelcomeService {
  constructor(private readonly mailer: Mailer) {}

  sendWelcome(to: string, name: string) {
    return this.mailer.sendTemplate("welcome", { name }, { to });
  }
}

const memory = new MemoryEmailTransport();

const emailModule = EmailModule.forRoot({
  global: false,
  transport: memory,
  ownsTransport: true,
  from: { name: "Sunx 团队", address: "no-reply@example.com" },
  replyTo: "support@example.com",
  headers: { "X-App-Name": "sunx-demo" },
  templates: {
    welcome: (data: WelcomeData) => ({
      subject: `欢迎加入，${data.name}`,
      text: `你好 ${data.name}，欢迎使用 Sunx！`,
      html: `<p>你好 <strong>${escapeHtml(data.name)}</strong>，欢迎使用 Sunx！</p>`,
    }),
  },
});

const appModule = defineModule({
  name: "AppModule",
  imports: [emailModule],
  providers: [WelcomeService],
  exports: [WelcomeService],
});

const app = createApp(appModule, { logger: createLogger({ level: "info" }) });

try {
  await app.init();
  await app.start();

  const service = app.get(WelcomeService);
  const receipt = await service.sendWelcome("ada@example.com", "Ada");
  console.log("投递结果:", receipt.id, "发件箱条数:", memory.size);
} finally {
  await app.stop();
  await app.close();
}
```

---

## 3. 异步工厂接入：`EmailModule.forRootAsync()`

生产服务通常依赖强类型 `AppConfig` 或其他异步模块来读取 API Key、默认发件人、超时与预发重定向配置。通过 `EmailModule.forRootAsync()` 的 `imports`、`inject` 与 `useFactory` 即可按环境动态装配：

```ts
import { EmailModule, LogEmailTransport } from "@sunxjs/email";
import { ResendEmailTransport } from "@sunxjs/email/resend";
import { emailTraceHook } from "@sunxjs/logger";
import { AppConfig, configModule } from "./config.ts";

export const emailModule = EmailModule.forRootAsync({
  global: true,
  imports: [configModule],
  inject: [AppConfig],
  useFactory: (config: AppConfig) => {
    const { mail } = config.values;
    const isProd = Boolean(mail.resendApiKey);

    return {
      from: {
        name: "Sunx Notifications",
        address: mail.from,
      },
      replyTo: mail.replyTo,
      transport: isProd
        ? new ResendEmailTransport({ apiKey: mail.resendApiKey!, timeout: 10_000 })
        : new LogEmailTransport({ level: "info" }),
      ownsTransport: true,
      // 预发环境配置 overrideTo 可彻底杜绝误发给真实客户
      overrideTo: mail.overrideTo,
      retry: { maxAttempts: 3, delay: 250, maxDelay: 2_000, jitter: true },
      onBeforeSend: emailTraceHook(),
    };
  },
});
```

---

## 4. `MailerOptions` 与 `EmailModuleOptions` 完整配置表

`EmailModule.forRoot()` 接收 `EmailModuleOptions`（即 `MailerOptions & { global?: boolean }`）；`EmailModule.forRootAsync()` 接收 `EmailModuleAsyncOptions`（`imports`、`inject`、`useFactory`、`global`）。

| 选项 | 类型 | 默认值 | 说明 |
|---|---|---|---|
| `transport` | `EmailTransport` | 自动创建 `MemoryEmailTransport` | 底层邮件传输器实例 |
| `ownsTransport` | `boolean` | 省略 `transport` 时为 `true`，外部传入时为 `false` | 是否由 `Mailer.close()` 接管底层传输器的 `close()` 生命周期 |
| `from` | `EmailAddressInput` | `undefined` | 默认发件人；单封邮件省略 `from` 时回退使用 |
| `replyTo` | `EmailAddressInput \| readonly EmailAddressInput[]` | `undefined` | 默认回复地址；单封邮件省略 `replyTo` 时回退使用 |
| `headers` | `Readonly<Record<string, string>>` | `{}` | 默认自定义邮件头（大小写不敏感合并，单封消息优先） |
| `overrideTo` | `EmailAddressInput \| readonly EmailAddressInput[]` | `undefined` | 预发/测试安全重定向：强制替换 `to`、清空 `cc`/`bcc`，并写入 `X-Sunx-Original-*` 头 |
| `templates` | `Templates extends EmailTemplateMap` | `{}` | 初始化注册的命名模板映射 |
| `maxAttachments` | `number` | `20` | 单封邮件允许的最大附件个数（正整数） |
| `maxTotalAttachmentBytes` | `number` | `25 * 1024 * 1024`（25 MiB） | 单封邮件所有附件合计最大字节数（正整数） |
| `retry` | `EmailRetryOptions` | `{ maxAttempts: 1, delay: 200, maxDelay: 5000, jitter: true }` | 针对可重试 `EmailTransportError` 的指数退避配置（毫秒） |
| `batchConcurrency` | `number` | `5` | 底层传输器未实现原生 `sendBatch()` 时的有界并发度（正整数） |
| `observer` | `EmailObserver` | `undefined` | 单个零隐私旁路观测器（异常自动隔离） |
| `observers` | `readonly EmailObserver[]` | `[]` | 多个旁路观测器列表（与 `observer` 合并依次触发，各自独立隔离） |
| `onBeforeSend` | `EmailBeforeSendHook` | `undefined` | 发送前同步钩子，可向 `headers` 注入追踪头或租户头（异常隔离并回退原始头） |
| `logger` | `Logger` | DI 中注入 Core `LOGGER`；独立模式静默 | 日志实例，由 `Mailer` 经 `packageLogger(logger, "email")` 单次包装 |
| `clock` | `EmailClock` | 系统时钟（`Date.now` / `performance.now` / `setTimeout`） | 时钟与退避休眠抽象，便于 0ms 确定性单元测试 |
| `global`（仅模块） | `boolean` | `false` | 仅 `EmailModule.forRoot()` / `forRootAsync()` 可用，是否注册为受控全局模块 |

---

## 5. 资源所有权与优雅停机

`@sunxjs/email` 在 `Mailer` 与传输器两层都遵循显式所有权原则，防止误关共享连接池或遗漏资源释放：

1. **排空在途请求**：调用 `mailer.close()`（或触发 Core 的 `onApplicationShutdown` / `onModuleDestroy`）时，`Mailer` 会立刻标记为关闭（后续新请求直接抛 `EmailClosedError`），随后通过 `Promise.allSettled` 等待当前所有在途的 `send()` / `sendBatch()` / `sendTemplate()` 完成，最后再关闭受管传输器。
2. **显式控制 `ownsTransport`**：
   - 省略 `transport` 时，`Mailer` 自动创建 `MemoryEmailTransport` 且 `ownsTransport` 默认为 `true`；
   - 传入外部构造的传输器（例如 `new SmtpEmailTransport({ host, pool: true })`）时，`ownsTransport` 默认为 `false`——如果你希望应用停机时自动关闭 SMTP 连接池，务必显式传入 **`ownsTransport: true`**。
3. **幂等关闭**：`mailer.close()` 多次并发或顺序调用都是幂等的，共享同一个关闭 Promise，不会重复关闭底层连接。

---

## 下一步

- [Mailer 核心 API 与消息发送](/infra/email/mailer-and-messages) — 深入掌握 `send()`、`sendBatch()`、附件与内联图片、重试策略和 `AbortSignal`。
- [内置传输器](/infra/email/transports) — 查看全部 5 个内置传输器的完整配置项与生产示例。
