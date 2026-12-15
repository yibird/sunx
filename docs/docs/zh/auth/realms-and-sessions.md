# 多账号体系与会话生命周期

本章深入介绍 `@sunxjs/auth` 的核心领域模型：如何定义隔离的多账号体系、三种令牌模式的取舍、双超时滑动续期机制、多端并发策略，以及 `AuthService` 的全部会话治理 API。

---

## 1. 多账号体系隔离（`defineAuth`）

在真实业务中，一个后端常常同时服务 **C 端普通用户** 与 **B 端后台管理员**——两者数据表不同（ID 可能都从 `1` 开始）、有效期不同、Cookie 名不同、权限体系也完全不同。

通过 `defineAuth()` 为每套账号体系声明独立定义，即可实现**存储前缀、DI Token、HTTP/RPC 上下文与 TypeScript 类型四重隔离**：

```ts
import { defineAuth, type AuthServiceOf, type SessionOf } from "@sunxjs/auth";

// C 端用户体系
export const userAuth = defineAuth({
  realm: "user",                                 // 仅允许字母、数字、_ 和 -
  roles: ["member", "vip"] as const,
  permissions: ["order:read", "order:write"] as const,
  devices: ["web", "ios", "android"] as const,
}).withData<{ readonly tenantId: string; readonly tier: "free" | "pro" }>();

// B 端管理员体系（与 userAuth 彻底隔离，即使 subjectId 都是 "1" 也互不干扰）
export const adminAuth = defineAuth({
  realm: "admin",
  roles: ["operator", "super_admin"] as const,
  permissions: ["tenant:manage", "audit:read", "user:kick"] as const,
  devices: ["console"] as const,
}).withSubject<`admin_${string}`>();             // 可选进一步约束 subjectId 的模板字面量类型

export type UserSession = SessionOf<typeof userAuth>;
export type AdminSession = SessionOf<typeof adminAuth>;
export type UserAuthService = AuthServiceOf<typeof userAuth>;
export type AdminAuthService = AuthServiceOf<typeof adminAuth>;
```

### `defineAuth` 辅助类型一览

| 类型工具 | 作用 |
|---|---|
| `SessionOf<typeof userAuth>` | 提取强类型 `AuthSession`（含 `subjectId`、`device`、`data` 等） |
| `AuthServiceOf<typeof userAuth>` | 提取强类型 `AuthService` |
| `RoleOf<typeof userAuth>` | 提取角色字面量联合类型（如 `"member" \| "vip"`） |
| `PermissionOf<typeof userAuth>` | 提取权限字面量联合类型 |
| `DeviceOf<typeof userAuth>` | 提取设备字面量联合类型 |
| `SessionDataOf<typeof userAuth>` | 提取 `.withData<T>()` 声明的载荷类型 |

---

## 2. 模块注册：`AuthModule` 的 4 种工厂方法

| 工厂方法 | 适用场景 | 导出的 DI Token |
|---|---|---|
| `AuthModule.forRoot(options)` | 单账号体系同步配置 | `AuthService`（类 Token）+ `auth.token`（别名） |
| `AuthModule.forRootAsync(options)` | 单账号体系异步配置（注入 `Config`/`Cache`/`Redis`） | `AuthService` + `options.auth.token`（若传入 `auth`） |
| `AuthModule.forRealm(auth, options)` | 多账号体系同步配置（可同时注册多个不同 `realm`） | `auth.token`（每个 realm 独立 `rootToken`，防止重复注册同一 realm） |
| `AuthModule.forRealmAsync(auth, options)` | 多账号体系异步配置 | `auth.token` |

```ts
import { defineModule, Config } from "@sunxjs/core";
import { Cache } from "@sunxjs/cache";
import { AuthModule } from "@sunxjs/auth";
import { RedisAuthStore } from "@sunxjs/auth/redis";
import { userAuth, adminAuth } from "./auth.ts";

// 异步注册 C 端体系（复用容器中的共享 Cache 与 Config）
const userAuthMod = AuthModule.forRealmAsync(userAuth, {
  imports: [CacheAppModule],
  inject: [Config, Cache],
  useFactory: (config: Config<AppConfig>, cache: Cache) => ({
    mode: "stateful",
    store: new RedisAuthStore({ url: config.get("redis.url") }),
    ownsStore: true,                 // 本模块内部创建的 store 由服务关闭时自动释放
    ttl: 7 * 24 * 60 * 60 * 1000,
    activeTimeout: 30 * 60 * 1000,
    concurrency: { policy: "replace-same-device", maxSessions: 5 },
    permissionCache: { cache, ttl: 5 * 60 * 1000 },
    resolveRoles: (id) => userRepo.findRoles(id),
    resolvePermissions: (id) => userRepo.findPermissions(id),
  }),
});

// 同步注册 B 端体系（更严格的单点互斥与短超时）
const adminAuthMod = AuthModule.forRealm(adminAuth, {
  mode: "stateful",
  ttl: 8 * 60 * 60 * 1000,
  activeTimeout: 15 * 60 * 1000,
  concurrency: { policy: "replace-all" }, // 管理员任意设备登录即顶掉旧会话
});

export const AppModule = defineModule({
  name: "AppModule",
  imports: [userAuthMod, adminAuthMod],
});
```

---

## 3. 三种令牌模式对比（`mode`）

同一套业务代码只需修改 `mode` 即可在三种架构间切换：

| 模式 | 令牌形态 | 查存储开销 | 踢人 / 顶人 / 在线设备列表 / 滑动续期 | 适用场景 |
|---|---|---|---|---|
| **`"stateful"`**（默认） | `${prefix}${sessionId}.${secret}`（仅存 `sha256(secret)`） | 每次 `verify` 1 次 O(1) 读取 | **完整支持** | 绝大多数 Web/App/SaaS 后台（推荐默认） |
| **`"jwt"`** | 标准紧凑 JWS（3 段） | **零存储 I/O** | 不支持（调用 `kickout`/`listSessions` 抛 `AuthConfigurationError`） | 极致吞吐、短命访问令牌、离线验签网关 |
| **`"hybrid-jwt"`** | 标准紧凑 JWS（`jti = sessionId`）+ Store 存摘要 | 先本地验签拦截伪造，通过后再查 Store | **完整支持** | 需要客户端/边缘网关读 JWT 声明，同时保留服务端秒级踢人能力 |

---

## 4. 双超时滑动续期与多端并发治理

### 双超时机制（`ttl` + `activeTimeout` + `renewThrottle`）

- **`ttl`**（毫秒，默认 `604_800_000`，即 7 天）：会话的**绝对最大寿命**。到期后抛出 `AuthUnauthenticatedError`（`reason: "expired"`）。
- **`activeTimeout`**（毫秒，可选，如 `30 * 60 * 1000`）：**无操作空闲超时**。若超过该时长没有任何请求通过 `verify()`，抛出 `AuthUnauthenticatedError`（`reason: "inactive"`）。
- **`renewThrottle`**（毫秒，默认 `60_000`，即 1 分钟；设为 `0` 关闭节流）：滑动续期写入节流窗口。当同一页面并发发出 20 个 API 请求时，只在距上次写入满节流间隔后才回写 Store，大幅降低 Redis 写压力。框架会自动将其钳制在 `activeTimeout / 3` 以内，确保短超时测试也能稳定续期。

### 多端并发策略（`concurrency`）与墓碑（Tombstone）

| `concurrency.policy` | 登录行为 | 被顶旧会话下次请求收到的错误 |
|---|---|---|
| `"allow"`（默认） | 允许所有设备自由多开（若配置 `maxSessions`，超限时按 `createdAt` 淘汰最旧会话） | 超限被淘汰的旧会话收到 `AuthUnauthenticatedError`（`reason: "replaced"`） |
| `"replace-same-device"` | 同 `device` 互斥顶出（如新 `web` 顶掉旧 `web`），不同 `device`（如 `ios`）保持在线；同时受 `maxSessions` 约束 | 被顶旧会话收到 `AuthUnauthenticatedError`（`reason: "replaced"`） |
| `"replace-all"` | 全局单点登录：顶掉该主体下所有设备的全部旧会话 | 所有旧会话收到 `AuthUnauthenticatedError`（`reason: "replaced"`） |

:::tip 安全的墓碑校验顺序

被 `kickout` 或 `replaced` 的会话不会立即物理删除，而是写为保留 `tokenHash` 的墓碑记录（默认保留 `tombstoneTtl: 86_400_000` 即 24 小时，受原会话剩余 TTL 上限约束；设为 `0` 可关闭墓碑）。
`verify()` 会**先以常量时间校验 `tokenHash`**，确认令牌真实后才返回 `"kicked"` / `"replaced"`，防止攻击者伪造 `sessionId` 探测会话状态。

:::

---

## 5. `AuthService` 完整配置与方法 API

### `AuthServiceOptions` 配置表

| 选项 | 类型 | 默认值 | 说明 |
|---|---|---|---|
| `auth` | `AuthDefinition<TSchema>` | `DEFAULT_AUTH` | 绑定的强类型账号体系定义 |
| `mode` | `"stateful" \| "jwt" \| "hybrid-jwt"` | `"stateful"` | 认证令牌模式 |
| `store` | `AuthStore` | `new MemoryAuthStore()` | 会话存储（`MemoryAuthStore`、`CacheAuthStore`、`RedisAuthStore` 或自定义） |
| `ownsStore` | `boolean` | 外部传入 `false` / 内部 `true` | `close()` 时是否顺带关闭 `store` |
| `ttl` | `number`（毫秒） | `604_800_000`（7 天） | 绝对过期时长（正数毫秒） |
| `activeTimeout` | `number`（毫秒） | `undefined`（关闭） | 空闲滑动超时时长（正数毫秒） |
| `renewThrottle` | `number`（毫秒） | `60_000`（1 分钟） | 滑动续期写入节流间隔（`0` 表示每次校验均续期） |
| `tombstoneTtl` | `number`（毫秒） | `86_400_000`（24 小时） | 踢出/顶出/过期墓碑保留时长（`0` 表示直接删除） |
| `tokenByteLength` | `number` (`16`–`256`) | `32` | 有状态令牌随机熵字节数（默认 256 bit） |
| `tokenPrefix` | `string` | `""` | 可选有状态令牌前缀（如 `"sxa_"`，不可含空白或 `.`） |
| `concurrency` | `{ policy?, maxSessions? }` | `{ policy: "allow" }` | 多端并发与最大在线会话数治理 |
| `jwt` | `AuthJwtModeOptions` | — | `"jwt"` / `"hybrid-jwt"` 必填的签名密钥、算法、`kid`、`issuer`/`audience` 配置 |
| `resolveRoles` / `resolvePermissions` | 异步/同步函数 | — | 角色与权限加载器（见下一章） |
| `permissionCache` | `{ cache, ttl?, keyPrefix? }` | — | 角色/权限缓存配置（见下一章） |
| `clock` / `logger` / `eventBus` / `observers` | 基础设施钩子 | Core 自动注入 | 时钟、日志、事件总线与旁路观测 |

### `AuthService` 会话治理方法速查

| 方法 | 返回值 | 说明 |
|---|---|---|
| `login(subjectId, options?)` | `Promise<LoginResult>` | 签发令牌并返回 `{ token, session, replacedSessionIds }`；支持单次覆盖 `ttl` / `activeTimeout` / `device` / `data` |
| `verify(token, options?)` | `Promise<AuthSession>` | 校验令牌并自动执行节流滑动续期（传 `{ renew: false }` 仅校验不续期）；失败抛出 `AuthUnauthenticatedError` |
| `verifyDetailed(token, options?)` | `Promise<{ session, renewed }>` | 校验令牌并返回本次是否触发了滑动续期 |
| `authenticate(token, options?)` | `Promise<AuthenticateResult>` | 非抛错版校验，返回 `{ ok: true, session, renewed }` 或 `{ ok: false, error }` |
| `logout(sessionId)` | `Promise<boolean>` | 按 `sessionId` 主动正常登出（直接删除，不写踢出墓碑） |
| `logoutByToken(token)` | `Promise<boolean>` | 根据令牌注销对应会话（无效/已过期令牌安全返回 `false`） |
| `logoutAll(subjectId, { device? })` | `Promise<number>` | 注销主体全部（或指定设备）活跃会话，返回注销条数 |
| `kickout(subjectId, { device? })` | `Promise<number>` | 强制踢出主体全部（或指定设备）活跃会话，写入 `"kicked"` 墓碑 |
| `kickoutSession(sessionId)` | `Promise<boolean>` | 强制踢出单个指定 `sessionId` |
| `getSession(sessionId)` | `Promise<AuthSession \| undefined>` | 读取单个在线活跃会话 |
| `listSessions(subjectId, { device? })` | `Promise<readonly AuthSession[]>` | 列出主体全部在线设备会话（按 `createdAt` 升序） |
| `updateSessionData(sessionId, updater)` | `Promise<AuthSession \| undefined>` | 原地更新在线会话自定义 `data` 并保留原有剩余 TTL |
