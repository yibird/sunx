# @sunxjs/drizzle

`@sunxjs/core` 的 Drizzle ORM 1.0 集成模块，面向 Bun 原生驱动（`drizzle-orm/bun-sql/*` 与 `drizzle-orm/bun-sqlite`）。

## 特性

- 四种互斥数据源：`sql`（复用 `@sunxjs/sql` 连接池）、`connection`（由模块创建并托管 `Bun.SQL`）、`client`（借用 `Bun.SQL` 或 `bun:sqlite` `Database`）、`db`（借用已构建的 Drizzle 实例，如 `withReplicas()`）
- 异步配置：`DrizzleModule.forRootAsync()` 支持 `useFactory` / `useClass` / `useExisting`
- 自动关系查询：支持 Drizzle 1.0 `defineRelations()` 与 `relations` 选项（兼容 `schema`）
- SQLite 安全处理：`connection` 指向 SQLite 时自动开启 `safeIntegers: true`；`bun:sqlite` 自动安装异步 `db.transaction()` 守卫并由 `SqliteTurnCoordinator` 按 `Database` 实例串行化事务排队
- 事务管理：`DrizzleTransactionHost`（`required` / `nested` / `requiresNew`）、`@Transactional()`、`afterCommit()`、`withoutTransaction()`、`AbortSignal` 自动回滚
- 生态辅助：`bunSqlOf()` / `host.sql`、`classifySqlError()`、`drizzleCheck()`、`drizzleInMemory()`、`DRIZZLE_EVENTS`

## 快速开始

```ts
import { Module } from "@sunxjs/core";
import { DrizzleModule, InjectDrizzle, Transactional } from "@sunxjs/drizzle";
import { SqlModule } from "@sunxjs/sql";
import { defineRelations } from "drizzle-orm";
import { pgTable, serial, text } from "drizzle-orm/pg-core";

export const users = pgTable("users", {
  id: serial("id").primaryKey(),
  name: text("name").notNull(),
});

export const relations = defineRelations({ users });

class UserService {
  @InjectDrizzle()
  db!: any;

  @Transactional()
  async createUser(name: string) {
    return this.db.insert(users).values({ name }).returning();
  }
}

@Module({
  imports: [
    SqlModule.forRoot(process.env.DATABASE_URL!),
    DrizzleModule.forRoot({ sql: "default", relations }),
  ],
  providers: [UserService],
})
export class AppModule {}
```

## 健康检查与测试

```ts
import { drizzleCheck, drizzleInMemory } from "@sunxjs/drizzle";

const check = drizzleCheck(db);
using testDb = drizzleInMemory({
  relations,
  setup: (client) => client.exec("CREATE TABLE ..."),
});
```

## 命令

```bash
bun run --cwd packages/drizzle typecheck
bun run --cwd packages/drizzle test
```
