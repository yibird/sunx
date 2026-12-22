# @sunxjs/idempotency 兼容性说明

**状态：pre-1.0。当前不承诺 semver。**

## 公共入口

- 稳定公共入口仅包含 `package.json` 声明的 3 个导出路径：
  - `@sunxjs/idempotency`（`packages/idempotency/index.ts`）：核心服务、错误体系、事件常量、装饰器（`@Idempotent` / `@SkipIdempotency`）、HTTP 中间件、内存与 Redis 存储及 DI 模块。
  - `@sunxjs/idempotency/redis`（`packages/idempotency/src/stores/redis/index.ts`）：`RedisIdempotencyStore` 与原子 Lua 脚本常量。
  - `@sunxjs/idempotency/testing`（`packages/idempotency/src/testing/contracts.ts`）：`verifyIdempotencyStoreContract()` 与 `createFakeRedisClient()`。
- 公共运行时导出清单由 `test/public-api.test.ts` 固定，无默认导出（`default`）。

## 运行时与依赖约束

- 运行时基线为 Bun 1.5.0+（依赖原生 `Bun.RedisClient`、`Bun.CryptoHasher` 与 `Bun.randomUUIDv7`）。
- 零第三方运行时依赖，仅依赖工作区包 `@sunxjs/core` 与 `@sunxjs/http`。

## Redis 连接所有权与原子语义

- 外部通过 `options.client` 或 `IdempotencyModule.forRoot({ redis: client })` 传入的 Redis 客户端默认 `ownsClient = false`，`store.close()` 与应用关闭时不会关闭共享连接；仅当显式 `ownsClient: true` 或由 store 内部通过 `url` 创建时才在 `close()` 中关闭。
- `acquire`、`complete`、`release`、`extend` 全部通过 Redis Lua 脚本原子校验 `state === "processing"` 与 `lockToken` 栅栏令牌。

## 错误类型与事件契约

- 调用方应通过 `instanceof` 区分 `@sunxjs/idempotency` 导出的 9 个类型化异常类及其结构化字段（如 `header`、`key`、`reason`、`store`、`operation`、`size`、`maxBytes`）。
- `EventBus` 事件名常量 `IDEMPOTENCY_EVENTS` 与 `IdempotencyObserver` 均为旁路能力，异常与异步拒绝自动隔离。
