---
title: SQL
---

# SQL（`@sunxjs/sql`）

`@sunxjs/sql` 是基于 `@sunxjs/core` 与 Bun 1.5+ 原生 `Bun.SQL` 的零封装数据库模块，**零第三方运行时依赖**。它直接暴露真实的 `Bun.SQL` 客户端实例（始终满足 `instanceof SQL`），并在其上提供模块生命周期校验、健康检查、命名多连接、旁路脱敏追踪与句柄解包。

## 安装

```bash
bun add @sunxjs/core @sunxjs/sql
```

## 快速开始

### 1. 注册默认连接并注入 `Sql`

```ts
import { createApp, defineModule, Injectable } from "@sunxjs/core";
import type { SQL } from "bun";
import { Sql, SqlModule } from "@sunxjs/sql";

@Injectable(Sql)
class UsersRepository {
  constructor(private readonly sql: SQL) {}

  async findById(id: number) {
    const [user] = await this.sql`SELECT id, name FROM users WHERE id = ${id}`;
    return user;
  }

  async create(name: string) {
    const [user] = await this.sql`
      INSERT INTO users ${this.sql({ name })}
      RETURNING id, name
    `;
    return user;
  }
}

const dbModule = SqlModule.forRoot({
  adapter: "sqlite",
  filename: ":memory:",
  verifyConnection: true, // 默认 true，启动期执行 SELECT 1
  closeTimeout: 5_000,    // 默认 5000 毫秒，停机时换算为秒并调用 sql.close({ timeout })
});

const usersModule = defineModule({
  name: "Users",
  imports: [dbModule],
  providers: [UsersRepository],
});

const app = createApp({ name: "App", imports: [usersModule, dbModule] });
await app.init();
await app.start();

// 也支持直接传 URL 字符串：SqlModule.forRoot("postgres://user:pass@localhost:5432/app")
const health = await app.get(SqlModule.manager()).check();
console.log(health); // { name: "default", status: "up", latencyMs: ... }

await app.close();
```

### 2. 命名多连接与异步配置

```ts
import { Config } from "@sunxjs/core";
import { SqlModule } from "@sunxjs/sql";

const primaryDb = SqlModule.forRootAsync({
  inject: [Config],
  useFactory: (config) => ({
    url: config.getOrThrow<string>("database.url"),
    max: 20, // 连接池上限
  }),
});

const analyticsDb = SqlModule.forRoot({
  name: "analytics",
  url: "postgres://reader:pass@localhost:5432/analytics",
  max: 5,
});

// 注入方式：SqlModule.token("analytics") 与 SqlModule.manager("analytics")
```

### 3. 脱敏追踪与句柄解包

```ts
import { SQL } from "bun";
import { bindSqlHandle, sanitizeSql, traceSql, unwrapSql } from "@sunxjs/sql";

const traced = traceSql(new SQL("sqlite://:memory:"), {
  name: "primary",
  observer: {
    onOperation(obs) {
      // obs.statement 为脱敏后的 SQL 骨架（如 "SELECT * FROM users WHERE id = ?"），绝不包含参数值
      console.log(obs.operation, obs.command, obs.statement, obs.durationMs);
    },
  },
});

console.log(traced instanceof SQL); // true
const raw = unwrapSql(traced);      // 提取底层真实 Bun.SQL 实例

// 供 ORM 包装器绑定底层句柄
const ormWrapper = bindSqlHandle({ client: traced }, traced);
console.log(unwrapSql(ormWrapper) === raw); // true

// 单独复用单遍状态机 SQL 脱敏函数
const safe = sanitizeSql("SELECT * FROM users WHERE email = 'alice@acme.dev'");
// => "SELECT * FROM users WHERE email = ?"
```

## API 概览

| 导出 | 说明 |
|---|---|
| `Sql` | 默认连接 DI Token（`TypedToken<SQL>`） |
| `SqlModule.forRoot(url, options?)` / `forRoot(options)` | 注册同步连接 |
| `SqlModule.forRootAsync({ name?, imports?, inject?, useFactory })` | 从容器异步构造并注册连接 |
| `SqlModule.token(name?)` / `SqlModule.manager(name?)` | 获取命名连接与 `SqlManager` 的稳定 DI Token |
| `SqlManager` | 提供 `verify()`、`check()`、`close()` 及生命周期钩子 |
| `traceSql(sql, options?)` | 返回保持 `instanceof SQL` 的懒查询追踪代理；无观测器时直接返回原实例 |
| `sanitizeSql(query, maxLength?)` | 单遍状态机 SQL 脱敏（移除注释、脱敏字面量与数字、保留标识符） |
| `bindSqlHandle(wrapper, sql)` / `unwrapSql(value)` | 基于 `WeakMap` 的底层 `Bun.SQL` 句柄绑定与提取 |
| `SQL_EVENTS` | `sql.connection.*` 稳定事件名常量 |
| 错误类 | `SqlError`、`SqlConfigurationError`、`SqlConnectionError`、`SqlClosedError` |
