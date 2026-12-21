---
title: 数据总览
---

# 数据（Data）

Sunx 将数据库访问与多级缓存统一收口在 **数据** 章节下。所有模块都共享同一套 `@sunxjs/core` 约定：`forRoot` / `forRootAsync`、生命周期管理、领域异常类与稳定事件名。

## 模块选型

| 需求场景 | 推荐模块 | 核心特点 |
|---|---|---|
| 原生 SQL、极致性能、零第三方依赖 | [`@sunxjs/sql`](./sql) | 直接暴露真实 `Bun.SQL` 实例（`instanceof SQL`），内置连接校验、健康检查、命名多连接、单遍脱敏追踪与 `unwrapSql` / `bindSqlHandle` |
| 类型安全 SQL 构建器、关系查询与 Bun 原生驱动 | [`@sunxjs/drizzle`](./drizzle) | Drizzle ORM `1.0.0-rc.6` + `bun-sql/*` / `bun-sqlite`、复用 `@sunxjs/sql` 连接池、`DrizzleTransactionHost`、`@Transactional()`、SQLite 异步守卫与 `drizzleInMemory()` |
| Contract-based 纯 TS ORM 与交互式事务 | [`@sunxjs/prisma`](./prisma) | Prisma 8（`@prisma/orm-postgres` / `@prisma/orm-sqlite`）、惰性运行时加载、`PrismaTransactionHost`、`@Transactional()`、错误分类与健康检查 |
| 实体建模、关系映射、仓储与声明式事务 | [`@sunxjs/typeorm`](./typeorm) | TypeORM 1.x + TC39 Stage 3 实体装饰器适配、`BunSqliteDriver`（`bun:sqlite`）、SQLite 单连接串行化、`autoLoadEntities` 与 `@Transactional()` |
| 热点缓存、防击穿回源、L1/L2 多级一致性 | [`@sunxjs/cache`](./cache) | 零依赖 `MemoryStore`（O(1) LRU 淘汰）、Singleflight 请求合并、多节点失效通知与可插拔远程存储 |

## 统一生命周期与可观测约定

- **启动校验与停机清理**：数据客户端在 `init()` 阶段校验或初始化，在 `stop()` / `close()` 与启动失败回滚时自动销毁或关闭。
- **结构化事件与日志**：均通过 `packageLogger(logger, "<package>")` 输出日志，并通过 Core `EventBus` 发布稳定事件。
- **零隐式耦合**：数据库驱动与 ORM 按需安装，未使用的模块零运行时开销。
