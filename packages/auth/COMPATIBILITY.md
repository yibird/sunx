# `@sunxjs/auth` 兼容性与公共 API 契约

本文件记录 `@sunxjs/auth` 受兼容性保护的公开导出面、核心语义边界与测试保证。

## 稳定公共入口

仅 `package.json` `exports` 中声明的 5 个入口路径属于受支持的公开 API：

- `@sunxjs/auth`：核心认证/授权服务、`defineAuth`、`AuthModule`、密码与 JWT/Token 原语、RBAC 与资源策略、`MemoryAuthStore`、`CacheAuthStore`、`AUTH_EVENTS` 与全套 `AuthError` 子类。
- `@sunxjs/auth/http`：HTTP 认证中间件与模块（`HttpAuthModule`、`HttpAuthMiddleware`、`createHttpAuthMiddleware`）、`@RequireAuth` / `@RequireRoles` / `@RequirePermissions` / `@RequirePolicy` / `@Public` 装饰器、WebSocket `authenticateUpgrade`。
- `@sunxjs/auth/rpc`：RPC 认证拦截器（`rpcAuthInterceptor`）与过程级认证/权限守卫。
- `@sunxjs/auth/redis`：`RedisAuthStore` 分布式会话存储（兼容 Bun 原生 `RedisClient`）。
- `@sunxjs/auth/testing`：`verifyAuthStoreContract` 契约测试套件，供自定义 `AuthStore` 实现复用。

## 关键不变量

- 根入口不导入可选子路径（`./http`、`./rpc`、`./redis`、`./testing`），也不默认拉入可选对等依赖。
- 认证失败与权限不足必须通过 `AuthError` 子类（`instanceof`）区分，不依赖错误消息文本。
- 多 Realm 场景下不同 `defineAuth()` 实例之间的会话、Cookie、Token 与 `AsyncLocalStorage` 上下文严格隔离。
- 装饰了 `@RequireAuth` 等保护元数据的 HTTP 路由在缺少对应 `HttpAuthMiddleware` 时于启动期 fail-closed 报错。
- 外部传入的共享 Redis/Cache 客户端在 `close()` 时不归 `AuthStore` 销毁（严格资源所有权边界）。

所有不变量由 `packages/auth/test/`（含 `public-api.test.ts` 与 `stores.test.ts`）持续守护。
