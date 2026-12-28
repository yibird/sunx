# @sunxjs/prisma

`@sunxjs/core` 的 Prisma 8 集成模块，面向 contract-based 纯 TypeScript 运行时（`@prisma/orm-postgres` 与 `@prisma/orm-sqlite`）。

## 特性

- 三种互斥客户端来源：
  - `target: "postgres" | "sqlite"`（惰性动态加载对应 `@prisma/orm-*/runtime`）
  - `client`（外部预构建的 Prisma 8 客户端）
  - `factory`（同步/异步自定义工厂）
- 异步配置：`PrismaModule.forRootAsync()` 支持 `useFactory` / `useClass` / `useExisting`
- 事务传播：`PrismaTransactionHost`、`@Transactional()`、嵌套 savepoint（`propagation: "nested"`）、`requiresNew`、`afterCommit()`、`withoutTransaction()`、`AbortSignal` 自动回滚
- 事务感知 Proxy：`orm` / `sql` / `raw` / `prepare` / `fragment` / `toSql` / `query` / `execute` 跟随活跃事务；`connect` / `close` / `runtime` / `enums` / `nativeEnums` / `contract` / `context` / `stack` 始终留在顶层客户端
- 错误分类与健康检查：`classifyPrismaError()`、`prismaErrors()`、`prismaCheck()`、`PRISMA_EVENTS`

## 快速开始

```ts
import { Module } from "@sunxjs/core";
import { InjectPrisma, PrismaModule, Transactional } from "@sunxjs/prisma";
import type postgres from "@prisma/orm-postgres/runtime";
import { contract } from "./prisma/contract";

class UserService {
  @InjectPrisma()
  db!: ReturnType<typeof postgres<typeof contract>>;

  @Transactional()
  async createUser(email: string, name: string) {
    return this.db.orm.public.User.create({ email, name });
  }
}

@Module({
  imports: [
    PrismaModule.forRoot({
      target: "postgres",
      contract,
      url: process.env.DATABASE_URL!,
    }),
  ],
  providers: [UserService],
})
export class AppModule {}
```

## 注意事项

- **`prismaCheck(client)` 语义**：返回 `() => Promise<void>`（与 `@sunxjs/http-health` `health({ checks })` 对齐）——健康时 resolve `undefined`，异常时 reject，而非返回 `{ status: "ok" }`。
- **SQLite `CONTRACT.SIGNATURE_MISSING`**：在 `@prisma/orm-sqlite` 8.x 中，若数据库尚未通过 Prisma 迁移写入 contract signature 元数据行，开启 `verifyConnection: true` 或首次查询时上游可能输出 `CONTRACT.SIGNATURE_MISSING` 诊断日志；请通过 Prisma 迁移初始化目标库，或在纯内存测试场景中关注该日志行为。

## 命令

```bash
bun run --cwd packages/prisma typecheck
bun run --cwd packages/prisma test
```
