# @sunxjs/sql 兼容性说明

**状态：pre-1.0。当前不承诺 semver。**

## 公共入口

- 公共运行时入口仅为 `packages/sql/index.ts` 与测试契约入口 `packages/sql/src/testing/contracts.ts`（`@sunxjs/sql/testing`）。
- `src/` 下其余深路径不属于稳定公共契约。
- 公共运行时导出清单由 `test/public-api.test.ts` 固定，无默认导出（`default`）。

## 运行时与依赖约束

- 运行时基线为 Bun 1.5.0+（依赖原生 `Bun.SQL` 与 `SQL` 类）。
- 仅依赖 `@sunxjs/core`，不引入任何第三方运行时依赖。

## 零封装与句柄语义

- `Sql` 与 `SqlModule.token(name)` 始终暴露真实 `Bun.SQL` 实例或保持 `instanceof SQL === true` 的透明代理；业务查询异常（如 `SQL.PostgresError`、`SQL.MySQLError`、`SQL.SQLiteError`）原样透传，不做二次包装。
- 未配置 `observer` / `observers` 时，`SqlModule` 与 `traceSql()` 不创建 `Proxy`，零额外运行时开销。
- `bindSqlHandle(wrapper, sql)` 通过 `WeakMap` 登记并沿已有映射解析至根 `Bun.SQL` 实例；`unwrapSql(value)` 可安全提取真实句柄。

## 生命周期与连接管理

- `SqlModule.forRoot()` 与 `SqlModule.forRootAsync()` 以 `SqlModule.manager(name)` 作为 `DynamicModule.rootToken`，同一应用内多个不同 `name` 的连接可共存，相同 `name` 的重复声明会触发 Core 冲突检测。
- 默认 `verifyConnection: true`，在 `onModuleInit()` 阶段执行 `SELECT 1`，失败时抛出 `SqlConnectionError`。
- 默认 `closeTimeout: 5`（单位：秒，与 Bun `sql.close({ timeout })` 一致）；`SqlManager.close()` 幂等，并实现 `onModuleDestroy()`、`dispose()` 与 `[Symbol.asyncDispose]()`。
- `SqlManager.check()` 始终返回 `{ name, status, latencyMs, error? }`，不向外抛错。

## 追踪、脱敏与日志

- 模板字符串查询（``sql`...` ``）直接基于静态 `TemplateStringsArray` 构造骨架，绑定参数值永不进入脱敏函数或观测载荷。
- 懒查询（`SQL.Query`）在 `then`/`catch`/`finally`/`execute`/`readable`/`writable` 触发时才开始计时，不会因包裹代理而提前执行。
- 观测器（`observer` / `observers`）、日志与事件监听器的同步异常及异步拒绝均被隔离，不影响数据库主流程。
- 结构化日志仅单次通过 `packageLogger(logger, "sql")` 包裹，绝不打印连接 URL、凭据或查询参数值。

## 错误契约

所有模块错误均继承自 `SqlError`（包含 `SqlConfigurationError`、`SqlConnectionError`、`SqlClosedError`），`name` 保持类名（`this.name = new.target.name`）；调用方应使用 `instanceof` 分类，不要解析错误消息文本。
