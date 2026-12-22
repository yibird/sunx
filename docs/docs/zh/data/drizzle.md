---
title: Drizzle
---

# Drizzle ORM (`@sunxjs/drizzle`)

`@sunxjs/drizzle` 将 **Drizzle ORM 1.0**（当前锁定 `drizzle-orm@1.0.0-rc.6`）接入 `@sunxjs/core` 模块系统，专为 Bun 原生驱动（`drizzle-orm/bun-sql/*` 与 `drizzle-orm/bun-sqlite`）设计。核心能力包括：

- 四种互斥数据源：`sql`（复用 `@sunxjs/sql` 连接池）、`connection`（模块托管 `Bun.SQL`）、`client`（借用 `Bun.SQL` 或 `bun:sqlite` `Database`）、`db`（借用已构建实例，如 `withReplicas()`）；
- 基于 `AsyncLocalStorage` 的 `DrizzleTransactionHost` 与 `@Transactional()` 装饰器，注入的 `db` 自动跟随当前事务；
- `bun:sqlite` 单连接安全防护：自动拒绝异步 `db.transaction()` 回调，并由 `SqliteTurnCoordinator` 按 `Database` 实例串行化事务排队；
- `bunSqlOf()` / `host.sql` 提取活跃 `Bun.SQL` 事务句柄、`classifySqlError()` 错误分类、`drizzleCheck()` 健康检查与 `drizzleInMemory()` 测试助手。

## 安装

```bash
bun add @sunxjs/drizzle drizzle-orm@1.0.0-rc.6
# 可选：若希望通过 sql: "default" 复用 @sunxjs/sql 连接池
bun add @sunxjs/sql
```

## Drizzle 1.0 写法差异提示

- **关系定义使用 `defineRelations()`**：传入 `relations` 选项（不再依赖 0.45 时代的 `schema` 选项，仍保留兼容透传）。
- **对象过滤语法**：`db.query.users.findFirst({ where: { id } })`。
- **驱动构造函数**：`drizzle({ client })`（切勿把 `client` 作为第 1 个位置参数传入）。

## 定义表与关系

```ts
// src/db/schema.ts
import { defineRelations } from "drizzle-orm";
import { integer, pgTable, serial, text } from "drizzle-orm/pg-core";

export const users = pgTable("users", {
  id: serial("id").primaryKey(),
  name: text("name").notNull(),
  email: text("email").notNull().unique(),
});

export const posts = pgTable("posts", {
  id: serial("id").primaryKey(),
  title: text("title").notNull(),
  authorId: integer("author_id")
    .notNull()
    .references(() => users.id),
});

// Drizzle 1.0 推荐用 defineRelations() 声明表间关系
export const relations = defineRelations({ users, posts }, (r) => ({
  posts: {
    author: r.one.users({
      from: r.posts.authorId,
      to: r.users.id,
    }),
  },
}));
```

## 注册 `DrizzleModule`

### 1. 四种互斥数据源

`DrizzleModule.forRoot()` 必须且只能指定 `sql`、`connection`、`client`、`db` 中的一个：

```ts
// src/app.module.ts
import { Module } from "@sunxjs/core";
import { DrizzleModule } from "@sunxjs/drizzle";
import { SqlModule } from "@sunxjs/sql";
import { relations } from "./db/schema";

@Module({
  imports: [
    // 方式 A（推荐）：复用 @sunxjs/sql 连接池，停机时由 SqlModule 统一关闭
    SqlModule.forRoot(process.env.DATABASE_URL!),
    DrizzleModule.forRoot({
      sql: "default", // 等价于 sql: true；命名连接传对应名称
      relations,
      casing: "snake_case", // 可选：自动在 JS camelCase 与 DB snake_case 间映射
    }),
  ],
})
export class AppModule {}
```

其他数据源示例：

```ts
// 方式 B：由 DrizzleModule 创建并托管 Bun.SQL 连接（默认启动期执行 SELECT 1，停机时关闭）
// 若指向 SQLite URL/选项，模块会自动补齐 safeIntegers: true
DrizzleModule.forRoot({
  name: "analytics",
  connection: { url: process.env.ANALYTICS_DATABASE_URL! },
  relations,
  verifyConnection: true, // 默认 true
  closeTimeout: 5, // 关闭时等待在途查询的秒数，默认 5
});

// 方式 C：借用外部创建的 Bun.SQL 或 bun:sqlite Database（默认不自动关闭）
DrizzleModule.forRoot({
  name: "local",
  client: sqliteDb,
  relations,
  autoCloseConnection: false, // 显式设为 true 可改为随应用关闭
  acquireTimeout: 5_000, // bun:sqlite 事务排队超时（毫秒）
});

// 方式 D：借用已构建的 Drizzle 实例（如 withReplicas() 读写分离实例）
DrizzleModule.forRoot({
  name: "ro",
  db: replicatedDb,
  autoCloseConnection: true, // 若开启，关闭时会同时关闭 $primary 与所有 $replicas 的 $client
});
```

### 2. 异步配置（`forRootAsync`）

支持 `useFactory`、`useClass` 与 `useExisting` 三种策略（三者互斥）：

```ts
import { Config } from "@sunxjs/core";
import { DrizzleModule } from "@sunxjs/drizzle";
import { relations } from "./db/schema";

DrizzleModule.forRootAsync({
  name: "default",
  inject: [Config] as const,
  useFactory: (config) => ({
    // 也可在外部传 sql: "default" 并在工厂中仅返回 relations/logger 等选项
    connection: config.get("DATABASE_URL"),
    relations,
    logger: config.get("NODE_ENV") !== "production",
  }),
});
```

## 注入与事务管理

### 使用 `@InjectDrizzle()` 与 `@Transactional()`

注入的数据库实例经过事务感知代理包裹：在事务内自动指向当前事务对象，在事务外回落到主数据库实例。协作服务无需改造签名即可加入同一事务：

```ts
import { Injectable } from "@sunxjs/core";
import { InjectDrizzle, Transactional } from "@sunxjs/drizzle";
import { eq } from "drizzle-orm";
import type { BunSQLDatabase } from "drizzle-orm/bun-sql/postgres";
import { posts, users, type relations } from "./db/schema";

type AppDb = BunSQLDatabase<typeof relations>;

@Injectable()
export class UserRepository {
  @InjectDrizzle()
  db!: AppDb;

  async findById(id: number) {
    return this.db.query.users.findFirst({ where: { id } });
  }

  async create(name: string, email: string) {
    const [row] = await this.db.insert(users).values({ name, email }).returning();
    return row!;
  }
}

@Injectable()
export class OnboardingService {
  @InjectDrizzle()
  db!: AppDb;

  constructor(private readonly users: UserRepository) {}

  @Transactional<AppDb>({
    config: { isolationLevel: "read committed" },
  })
  async register(name: string, email: string) {
    // 两条写入自动在同一事务中执行；任意抛错全部回滚
    const user = await this.users.create(name, email);
    await this.db.insert(posts).values({ title: "Welcome", authorId: user.id });
    return user;
  }
}
```

### 使用 `DrizzleTransactionHost`

通过 `@InjectTransactionHost()` 获取事务宿主，获得传播语义、`afterCommit()` 回调、`withoutTransaction()` 与 `AbortSignal` 取消支持：

```ts
import { Injectable } from "@sunxjs/core";
import {
  bunSqlOf,
  DrizzleTransactionHost,
  InjectDrizzle,
  InjectTransactionHost,
} from "@sunxjs/drizzle";

@Injectable()
export class OrderService {
  @InjectDrizzle()
  db!: any;

  @InjectTransactionHost()
  host!: DrizzleTransactionHost<any>;

  async checkout(signal: AbortSignal) {
    return this.host.withTransaction({ signal }, async () => {
      // 1. 注册仅在最外层事务提交后执行的副作用（savepoint 回滚时会自动丢弃）
      this.host.afterCommit(() => {
        console.log("Order committed, publish domain event");
      });

      // 2. 嵌套 Savepoint：失败仅回滚内部变更
      await this.host
        .withTransaction({ propagation: "nested" }, async () => {
          // 尝试性写入
        })
        .catch(() => undefined);

      // 3. 在 Bun.SQL 上提取当前事务的原生 Bun.SQL 句柄（bun:sqlite 会抛 NoTransactionError）
      const sql = this.host.sql; // 等价于 bunSqlOf(this.db)
      await sql`SELECT 1`;
    });
  }
}
```

| 传播模式 | 已有活跃事务时的行为 | 是否允许传 `config` |
|---|---|---|
| `"required"`（默认） | 直接加入当前事务 | 否（抛 `DrizzleTransactionError`） |
| `"nested"` | 开启 Savepoint 子事务 | 否（抛 `DrizzleTransactionError`） |
| `"requiresNew"` | 开启独立顶层事务（`bun:sqlite` 单连接会拒绝并抛 `DrizzleTransactionError`） | 是 |

## `bun:sqlite` 单连接安全防护

- `installSqliteSyncTransactionGuard()` 会在模块构建的 `bun:sqlite` 实例上拦截异步 `db.transaction(async () => ...)` 回调，避免 Drizzle 同步事务在首个 `await` 时提前提交。
- `SqliteTurnCoordinator` 按底层 `Database` 引用（`WeakMap`）维护串行队列；即使同一个 SQLite 文件/内存实例被多个命名 `DrizzleModule` 共享，也能防止交叉 `BEGIN` 冲突。等待超过 `acquireTimeout` 时抛出 `AcquireTimeoutError`。

## 错误分类、健康检查与测试

```ts
import { classifySqlError, drizzleCheck, drizzleInMemory } from "@sunxjs/drizzle";

// 1. 统一分类 DrizzleQueryError 及其底层 PG / MySQL / SQLite 驱动错误
try {
  await db.insert(users).values({ name: "Alice", email: "alice@example.com" });
} catch (error) {
  const kind = classifySqlError(error);
  // "unique" | "foreignKey" | "missingReference" | "notNull" | "check" | "invalidValue" | "conflict" | undefined
  if (kind === "unique") {
    // 映射为 HTTP 409 Conflict
  }
}

// 2. 与 @sunxjs/http-health health() 集成（若为 withReplicas() 会同时探测主库与所有副本）
const check = drizzleCheck(db);

// 3. 单元测试：零配置内存 bun:sqlite（自动挂载事务代理与异步守卫，支持 using 释放）
using testDb = drizzleInMemory({
  relations,
  setup: (client) => {
    client.exec("CREATE TABLE users (id INTEGER PRIMARY KEY AUTOINCREMENT, name TEXT NOT NULL, email TEXT NOT NULL UNIQUE)");
  },
});
await testDb.host.withTransaction(async () => {
  await testDb.insert(users).values({ name: "Test", email: "t@example.com" });
});
```

## 常用 API 速查

| 导出 | 说明 |
|---|---|
| `DrizzleModule` | `forRoot(options)` / `forRootAsync(options)` 动态模块 |
| `getDrizzleToken(name?)` / `getDrizzleTransactionHostToken(name?)` | 获取强类型 DI Token |
| `@InjectDrizzle(name?)` / `@InjectTransactionHost(name?)` | TC39 Stage 3 字段注入装饰器 |
| `@Transactional(nameOrOptions?)` | TC39 Stage 3 方法事务装饰器 |
| `DrizzleTransactionHost` | 显式事务控制：`withTransaction`、`afterCommit`、`withoutTransaction`、`runWithSignal`、`sql` |
| `bunSqlOf(txOrDb)` | 从 `Bun.SQL` 事务或代理 `db` 提取原生 `SQL` 事务句柄 |
| `classifySqlError(error)` | 跨 PG / MySQL / SQLite 归一化约束与并发冲突错误 |
| `drizzleCheck(db)` | 生成健康检查函数（兼容 `withReplicas()`） |
| `drizzleInMemory(options?)` | 创建带事务代理与 `Symbol.dispose` 的内存 `bun:sqlite` 数据库 |
| `DRIZZLE_EVENTS` | `drizzle.database.{connected,closed}`、`drizzle.transaction.{started,committed,rolledBack,afterCommitFailed}` |
