---
title: Prisma
---

# Prisma 8 (`@sunxjs/prisma`)

`@sunxjs/prisma` 面向 **Prisma 8** 的 contract-based 纯 TypeScript 运行时（`@prisma/orm-postgres` 与 `@prisma/orm-sqlite`）。无需 Rust 引擎或传统 `@prisma/client`，直接在 Bun 1.5+ 上运行：

- 三种互斥来源：`target: "postgres" | "sqlite"`（惰性动态加载对应 `@prisma/orm-*/runtime`）、`client`（外部预构建客户端）、`factory`（同步/异步工厂）；
- `AsyncLocalStorage` 事务宿主 `PrismaTransactionHost` 与 `@Transactional()`：自动将 `orm` / `sql` / `raw` / `prepare` / `fragment` / `toSql` / `query` / `execute` 重定向到活跃事务，而 `connect` / `close` / `runtime` / `enums` / `nativeEnums` / `contract` / `context` / `stack` 始终留在顶层客户端；
- 支持嵌套 Savepoint（`propagation: "nested"`）、`requiresNew`、`afterCommit()` 回调、`withoutTransaction()` 与 `AbortSignal` 取消回滚；
- 内置 `classifyPrismaError()` / `prismaErrors()`（兼容 Prisma 8 结构化错误、`SqlQueryError` 底层原因以及经典 `P20xx` 错误码）与 `prismaCheck()` 健康检查。

## 安装

```bash
bun add @sunxjs/prisma
# 按实际目标数据库安装对应 Prisma 8 运行时包
bun add @prisma/orm-postgres   # PostgreSQL
# 或
bun add @prisma/orm-sqlite     # SQLite
```

## 定义 Contract（Prisma 8）

Prisma 8 以 contract 描述数据模型，可通过 CLI 生成 `contract.json` + `contract.d.ts`（配合 `contractFromJson()`），或直接用 TypeScript `defineContract()` 构建：

```ts
// src/db/contract.ts
import {
  defineContract,
  field,
  model,
  sqlite3_38,
  sqliteDriver,
  type,
} from "@prisma/orm-sqlite/contract-builder";

export const contract = defineContract({
  // 显式声明目标数据库与驱动能力
  requiredCapabilities: [...sqlite3_38, ...sqliteDriver],
  models: {
    Account: model("Account", {
      fields: {
        id: field.column(type.Int()).id(),
        name: field.column(type.Text()),
        balance: field.column(type.Int()),
      },
    }),
  },
});
```

> 提示：在 PostgreSQL 上，`db.orm` 默认带命名空间前缀（例如 `db.orm.public.Account`）；在 SQLite 上为单命名空间（例如 `db.orm.Account`）。

## 注册 `PrismaModule`

### 1. 三种互斥来源

```ts
// src/app.module.ts
import { Module } from "@sunxjs/core";
import { PrismaModule } from "@sunxjs/prisma";
import { contract } from "./db/contract";

@Module({
  imports: [
    // 方式 A：由模块惰性加载 @prisma/orm-postgres/runtime 并托管连接生命周期
    PrismaModule.forRoot({
      target: "postgres",
      contract,
      url: process.env.DATABASE_URL!,
      poolOptions: { max: 10, idleTimeoutMillis: 30_000 },
      autoConnect: true, // 默认 true：在 init() 阶段调用 client.connect()
      verifyConnection: true, // 默认 false：设为 true 时额外执行 SELECT 1 探测
      autoDisconnect: true, // target/factory 默认 true，停机时调用 client.close()
    }),
  ],
})
export class AppModule {}
```

SQLite、外部 `client` 与 `factory` 用法：

```ts
// SQLite target
PrismaModule.forRoot({
  name: "local",
  target: "sqlite",
  contract,
  path: "./data/app.db",
});

// 借用外部已构建客户端（默认 autoDisconnect: false，由调用方负责 close）
PrismaModule.forRoot({
  name: "borrowed",
  client: prebuiltClient,
  autoDisconnect: false,
});

// 自定义同步/异步工厂（默认 autoDisconnect: true）
PrismaModule.forRoot({
  name: "custom",
  factory: async () => createMyPrismaClient(),
});
```

### 2. 异步配置（`forRootAsync`）

支持 `useFactory`、`useClass` 与 `useExisting`：

```ts
import { Config } from "@sunxjs/core";
import { PrismaModule } from "@sunxjs/prisma";
import { contract } from "./db/contract";

PrismaModule.forRootAsync({
  name: "default",
  inject: [Config] as const,
  useFactory: (config) => ({
    target: "postgres",
    contract,
    url: config.get("DATABASE_URL"),
    verifyConnection: config.get("NODE_ENV") === "production",
  }),
});
```

## 注入与事务管理

### `@InjectPrisma()` 与 `@Transactional()`

```ts
import { Injectable } from "@sunxjs/core";
import { InjectPrisma, Transactional } from "@sunxjs/prisma";
import type sqlite from "@prisma/orm-sqlite/runtime";
import type { contract } from "./db/contract";

type AppDb = ReturnType<typeof sqlite<typeof contract>>;

@Injectable()
export class LedgerService {
  @InjectPrisma()
  db!: AppDb;

  async adjust(id: number, delta: number) {
    // 处于事务中时，this.db.orm 自动指向活跃 TransactionContext
    const account = await this.db.orm.Account.where({ id }).first();
    await this.db.orm.Account.where({ id }).updateFirst({
      balance: account!.balance + delta,
    });
  }
}

@Injectable()
export class TransferService {
  static inject = [LedgerService] as const;

  constructor(private readonly ledger: LedgerService) {}

  @Transactional<AppDb>({
    config: { isolationLevel: "serializable" },
  })
  async transfer(fromId: number, toId: number, amount: number) {
    // 两次更新共享同一交互式事务；任意抛错全部回滚
    await this.ledger.adjust(fromId, -amount);
    await this.ledger.adjust(toId, amount);
  }
}
```

### `PrismaTransactionHost`

```ts
import { Injectable } from "@sunxjs/core";
import {
  InjectPrisma,
  InjectTransactionHost,
  PrismaTransactionHost,
} from "@sunxjs/prisma";

@Injectable()
export class CheckoutService {
  @InjectPrisma()
  db!: any;

  @InjectTransactionHost()
  host!: PrismaTransactionHost<any>;

  async placeOrder(signal: AbortSignal) {
    return this.host.withTransaction({ signal }, async () => {
      // 最外层提交后执行；若所在 savepoint 回滚则自动丢弃
      this.host.afterCommit(() => {
        console.log("Order committed");
      });

      // 嵌套 savepoint（拒绝在此处传 config）
      await this.host
        .withTransaction({ propagation: "nested" }, async () => {
          // 尝试性写入
        })
        .catch(() => undefined);

      // 临时脱离事务上下文，回到顶层 host.client
      await this.host.withoutTransaction(async () => {
        await this.db.orm.Account.where({ id: 1 }).first();
      });
    });
  }
}
```

### 事务代理行为表

| 成员 / 调用 | 活跃事务内的目标 | 事务外的目标 |
|---|---|---|
| `orm`、`sql`、`raw`、`prepare`、`fragment`、`toSql`、`query`、`execute` | 当前 `host.tx` | `host.client` |
| `transaction(fn, options?)` | 开启 Savepoint（传入 `options` 会抛 `PrismaTransactionError`） | 开启顶层事务并透传 `options` |
| `connect`、`close`、`runtime`、`enums`、`nativeEnums`、`contract`、`context`、`stack` | 始终指向 `host.client` | `host.client` |

## 错误分类与健康检查

```ts
import { classifyPrismaError, prismaCheck, prismaErrors } from "@sunxjs/prisma";

try {
  await db.orm.Account.create({ id: 1, name: "dup", balance: 0 });
} catch (error) {
  // 识别 Prisma 8 结构化错误、SqlQueryError 底层 cause（PG/SQLite/MySQL）与经典 P20xx 错误码
  const kind = classifyPrismaError(error);
  const info = prismaErrors(error);
  // info?.kind === "unique", info?.retryable === false
  if (kind === "unique") {
    // 映射为 HTTP 409 Conflict
  }
}

// 与 @sunxjs/http-health health() 集成
// SQLite 自动使用 codecId: "sqlite/integer@1"，Postgres 自动使用 "pg/int4@1"
// 约定：健康时 resolve void（undefined），异常时 reject
const check = prismaCheck(db);
```

:::info SQLite `CONTRACT.SIGNATURE_MISSING` 说明
`@prisma/orm-sqlite` 8.x 在对未执行 Prisma 迁移（尚未写入 contract signature 元数据行）的数据库执行建连/校验时，上游运行时可能输出 `CONTRACT.SIGNATURE_MISSING` 提示日志，但普通表 CRUD 仍可执行。生产环境请使用 Prisma 迁移初始化库结构与签名。
:::

## 常用 API 速查

| 导出 | 说明 |
|---|---|
| `PrismaModule` | `forRoot(options)` / `forRootAsync(options)` 动态模块 |
| `getPrismaToken(name?)` / `getPrismaTransactionHostToken(name?)` | 获取强类型 DI Token |
| `@InjectPrisma(name?)` / `@InjectTransactionHost(name?)` | TC39 Stage 3 字段注入装饰器 |
| `@Transactional(nameOrOptions?)` | TC39 Stage 3 方法事务装饰器 |
| `PrismaTransactionHost` | 显式事务控制：`withTransaction`、`afterCommit`、`withoutTransaction`、`runWithSignal`、`isTransactionActive` |
| `classifyPrismaError(error)` / `prismaErrors(error)` | 归一化 Prisma 8 结构化错误、`SqlQueryError` 与 `P20xx` 错误码（含 `retryable`） |
| `prismaCheck(client, options?)` | 生成健康检查函数（支持自定义 `ping` 或覆盖 `codecId`） |
| `PRISMA_EVENTS` | `prisma.client.{connected,closed}`、`prisma.transaction.{started,committed,rolledBack,afterCommitFailed}` |
