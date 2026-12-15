# `@sunxjs/idempotency` 设计文档

## 1. 目标与定位

`@sunxjs/idempotency` 为 Sunx 应用提供生产级的接口幂等与业务操作幂等能力：

- **零第三方运行时依赖**：基于 Bun 1.4.4+ 原生 `Bun.RedisClient` 与 `Bun.CryptoHasher`，无需引入 `ioredis` 或其他外部包。
- **Redis 连接复用与严格所有权边界**：`RedisIdempotencyStore` 支持直接注入已有的 `Bun.RedisClient`（或任意满足 `send(command, args)` 的兼容客户端），外部传入客户端 `ownsClient === false`，关闭 store 或应用停机时绝不会误关共享连接；未传 `client` 时由内部按 `url`/`redisOptions` 创建并托管关闭。
- **声明式 `@Idempotent` 装饰器**：可标注在 Controller 端点方法或 Controller 类上，支持自定义 Key 解析函数、请求头名、路由隔离、TTL、并发冲突策略、请求指纹校验与响应重放。
- **编程式 `IdempotencyService`**：不仅限于 HTTP，任何 Service、Queue 消费者或批处理任务都可直接调用 `idempotency.execute(...)`。

## 2. 状态机与并发安全

每条幂等记录具有清晰的状态机：

```text
  不存在 ──acquire(NX + PX lockTtlMs)──▶ processing (携带唯一 lockToken 栅栏令牌)
                                            │
                   ┌────────────────────────┼────────────────────────┐
                   │ 处理成功且可缓存         │ 异常 / 5xx / 不可缓存    │ 长任务心跳
                   ▼                        ▼                        ▼
           complete(lockToken)       release(lockToken)       extend(lockToken)
           (Lua 原子验 token)         (Lua 原子验 token)        (Lua 原子续租)
                   │                        │
                   ▼                        ▼
            completed (PX ttlMs)         已删除（允许重试）
```

### 关键并发保护

1. **单次原子 `ACQUIRE_LUA`**：在 Redis 中通过 Lua 脚本一次往返完成“不存在则 `SET NX PX`，已存在则返回旧记录”，消除 `SET NX` + `GET` 两步之间的过期竞态窗口。
2. **栅栏令牌（Fencing Token）**：每次获取锁生成唯一 `lockToken`。`complete`、`release`、`extend` 全部通过 Lua 原子校验 `state === "processing" && lockToken === ARGV[1]`，彻底杜绝 Worker A 锁超时后覆盖或误删 Worker B 状态的经典分布式锁问题。
3. **自动租约续期（Heartbeat）**：默认按 `Math.floor(lockTtlMs / 3)` 自动续租（可配置或 `0` 关闭），并在 `finally` 立即清理定时器，防止长耗时接口执行中锁意外过期。
4. **并发冲突策略**：
   - `onConflict: "reject"`（默认，符合 IETF Idempotency-Key 草案）：对正在执行中的重复请求立即返回 `409 Conflict` 并附带 `Retry-After` 响应头。
   - `onConflict: "wait"`：在 `waitTimeoutMs` 内按 `pollIntervalMs` 轮询等待（响应 `AbortSignal` 取消），若首个请求完成则无缝重放结果，否则返回 `409 Conflict`。

## 3. 完整幂等保障（补充能力）

1. **请求指纹一致性校验（Fingerprint）**：对 HTTP 方法、路径、规范化查询串与克隆后的原始请求体（不消耗下游 `ctx.req`）计算 SHA-256 指纹；相同 Key 携带不同参数重放时返回 `422 Unprocessable Entity`（抛出 `IdempotencyFingerprintMismatchError`），防止错误复用 Key 造成静默数据错乱。
2. **路由与自定义维度隔离**：默认按 `${method}:${path}` 隔离 Key，并支持 `keyPrefix` 与自定义 `key(ctx)` 函数（用户可按需在 `key` 中组合用户/租户等业务维度），确保不同端点使用相同客户端 Key 时绝不碰撞。
3. **响应安全重放与大小保护**：
   - 支持 `"replay"`（缓存并重放状态码、安全响应头与文本/二进制正文）与 `"lock-only"`（仅防重，完成后重复请求返回 409）两种模式。
   - 默认过滤 `set-cookie`、`connection`、`transfer-encoding`、`date` 等 hop-by-hop / 敏感响应头；自动跳过 `text/event-stream` 流式响应与超过 `maxResponseBytes` 的超大响应体。
   - 重放响应自动附加 `Idempotency-Replayed: true`（可配置头名或关闭）与可选 `Idempotency-Key`。
4. **智能状态码缓存策略**：默认仅缓存 `2xx` 响应；`5xx`、未捕获异常或客户端中断会自动释放锁以允许安全重试，支持通过 `shouldCacheStatus` 自定义。
5. **存储容错降级**：支持 `failureMode: "fail-closed"`（默认，Redis 故障返回 `503` 宁可拒绝也不重复扣款）与 `"fail-open"`（记录告警日志并放行执行）。
6. **输入校验与安全防护**：拒绝空 Key、超长 Key（默认 256 字符）以及含 `\r`、`\n`、`\0` 控制字符的 Key，防止响应头注入与协议异常。

## 4. 异常类与事件

- 异常类：`IdempotencyError` 基类及其子类（`IdempotencyConfigurationError`、`IdempotencyKeyError`、`IdempotencyConflictError`、`IdempotencyFingerprintMismatchError`、`IdempotencyStoreError`、`IdempotencyClosedError`）。
- EventBus 事件（导出常量 `IDEMPOTENCY_EVENTS`）：
  - `idempotency.record.acquired`
  - `idempotency.record.replayed`
  - `idempotency.record.completed`
  - `idempotency.record.released`
  - `idempotency.record.conflict`
  - `idempotency.record.mismatch`
  - `idempotency.store.failed`
- 观测钩子：`IdempotencyObserver.onOperation`（旁路隔离，供 `@sunxjs/observability` 或业务指标接入）。
