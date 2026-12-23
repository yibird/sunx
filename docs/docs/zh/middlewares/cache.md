# Cache（SWR 响应缓存）

`@sunxjs/http-cache` 是零第三方依赖的 HTTP 响应缓存中间件，采用 **`stale-while-revalidate`（过期后仍可使用，后台异步刷新）** 策略，内置自动生成 SHA-256 弱 `ETag`、`If-None-Match` → `304 Not Modified` 条件协商、**防并发击穿单飞归并（Single-Flight Stampede Protection）** 以及基于 Bun 原生 `bun:sqlite` 的持久化存储。

## 安装

```bash
bun add @sunxjs/http-cache
```

## 快速上手

### 内存 LRU + SWR 缓存

```ts
import { HttpModule } from "@sunxjs/http";
import { cache } from "@sunxjs/http-cache";

export const http = HttpModule.forRoot({
  middleware: [
    cache({
      ttl: 30_000, // 30 秒新鲜期（命中返回 X-Cache: HIT）
      swr: 120_000, // 过期后 120 秒内立即秒回旧快照（X-Cache: STALE），同时后台单飞刷新
      vary: ["accept-language"],
    }),
  ],
});
```

首次回源与命中响应头示例：

```http
# 首次请求（冷缓存）
HTTP/1.1 200 OK
x-cache: MISS
cache-control: public, max-age=30, stale-while-revalidate=120
etag: W/"1a-9f86d081884c7d659a2feaa0c55ad015"

# 30 秒内再次请求（同步命中）
HTTP/1.1 200 OK
x-cache: HIT
etag: W/"1a-9f86d081884c7d659a2feaa0c55ad015"

# 携带 If-None-Match 命中
HTTP/1.1 304 Not Modified
x-cache: HIT
etag: W/"1a-9f86d081884c7d659a2feaa0c55ad015"
```

### 基于 `bun:sqlite` 的持久化缓存

进程重启或滚动重启后无需重新冷启动回源，直接从本地 SQLite（WAL 模式 + 预编译 `Statement`）同步命中缓存：

```ts
import { Controller, Get, Middleware } from "@sunxjs/http";
import { cache, SqliteResponseCacheStore } from "@sunxjs/http-cache";

const reportCacheStore = new SqliteResponseCacheStore({
  path: "./data/http-cache.sqlite",
  maxEntries: 5_000,
});

@Controller("/reports")
@Middleware(
  cache({
    ttl: 60_000,
    swr: 300_000,
    store: reportCacheStore,
  }),
)
export class ReportsController {
  @Get("/summary")
  async summary() {
    return { revenue: 128_400, generatedAt: Date.now() };
  }
}
```

也可以直接通过 `sqlite` 快捷选项传入数据库路径：`cache({ sqlite: "./data/http-cache.sqlite", ttl: 60_000 })`。

## 核心机制

1. **零 `Promise` 同步快速路径（`sync: true`）**：非 `GET` / `HEAD` 请求、`skip` 放行请求，以及 `MemoryResponseCacheStore` 与 `SqliteResponseCacheStore` 的新鲜命中（`HIT`）、过期宽限命中（`STALE`）和 `304 Not Modified` 响应全部**纯同步返回**，零 `Promise` 分配。
2. **`stale-while-revalidate`（SWR）与作用域安全**：处于 `[freshUntil, staleUntil)` 窗口内的请求会以 0ms 回源延迟直接拿到旧缓存（或 `304`），同时后台仅启动**单次**异步 `next()` 刷新；后台刷新期间自动调用 `ctx.deferDispose()` 延长请求级 DI `ScopeContext` 生命周期直至刷新收尾，并支持 RFC 9111 §4.3.4 上游 `304` 时间戳续期。
3. **Single-Flight 防并发击穿**：冷启动或彻底过期（`now >= staleUntil`）时，同一缓存键上的 `N` 个并发请求自动归并为 **1 次**下游执行；若响应携带 `Set-Cookie`、`Cache-Control: private` / `no-store` 或流式体积超过 `maxBytes`，单飞协调器会自动降级隔离，杜绝跨用户隐私串号与响应体截断。
4. **自动弱 ETag 与 `304` 协商**：上游未设置 `ETag` 时自动按 `W/"<hexLen>-<sha256>"` 生成弱校验器；命中 `If-None-Match`（支持弱比较与 `*`）时直接返回遵循 RFC 9110 §15.4.5 头保留规范的 `304 Not Modified`。

## API

### `cache(options?: HttpCacheOptions): HttpMiddleware`（别名：`httpCache`）

### 导出存储类与契约

- `MemoryResponseCacheStore`：内置 LRU 内存存储（支持 `maxEntries` 上限）。
- `SqliteResponseCacheStore`：基于 `bun:sqlite` 的持久化存储，构造参数 `SqliteCacheStoreOptions`：
  - `path?: string`（默认 `":memory:"`）
  - `tableName?: string`（默认 `"sunx_http_cache"`）
  - `maxEntries?: number`（默认 `1_000`）
  - `wal?: boolean`（默认 `true`）
  - `busyTimeout?: number`（默认 `5_000`）
- `ResponseCacheStore`：自定义后端需实现的接口（`get` / `set` / `delete` 及可选 `clear` / `close`）。

#### `HttpCacheOptions`

| 选项 | 类型 | 默认值 | 说明 |
| --- | --- | --- | --- |
| `ttl` | `number` | `60_000` | 默认新鲜期毫秒数（若开启 `respectCacheControl` 且响应含 `s-maxage` / `max-age`，以响应头为准） |
| `swr` | `number` | `60_000` | 默认 `stale-while-revalidate` 宽限期毫秒数（设为 `0` 关闭过期秒回） |
| `maxBytes` | `number` | `5_242_880` | 单条响应允许缓存的最大字节数（默认 `5 MiB`，超出时零截断流式透传并标记 `BYPASS`） |
| `maxEntries` | `number` | `1_000` | 默认内存或 `sqlite` 快捷存储的最大缓存条目数 |
| `vary` | `readonly string[]` | `[]` | 额外拼入默认缓存键的请求头名列表（自动转小写） |
| `keyGenerator` | `(ctx: HttpContext) => string` | 路径 + 查询串 + `vary` | 自定义缓存键生成函数 |
| `statuses` | `readonly number[]` | `[200]` | 允许写入缓存的响应状态码集合 |
| `respectCacheControl` | `boolean` | `true` | 是否遵循响应 `Cache-Control`（`no-store`、`private`、`no-cache`、`s-maxage`、`max-age`、`stale-while-revalidate`） |
| `emitCacheControl` | `boolean` | `true` | 上游未返回 `Cache-Control` 时自动补充 `public, max-age=..., stale-while-revalidate=...` |
| `cacheAuthenticated` | `boolean` | `false` | 是否允许缓存携带 `Authorization` 请求头的请求 |
| `cacheSetCookie` | `boolean` | `false` | 是否允许缓存携带 `Set-Cookie` 响应头的响应 |
| `cacheHeader` | `string \| false` | `"x-cache"` | 缓存状态响应头（`HIT` / `MISS` / `STALE` / `BYPASS`；`false` 关闭输出） |
| `store` | `ResponseCacheStore` | `MemoryResponseCacheStore` | 自定义存储实例（与 `sqlite` 互斥） |
| `sqlite` | `string \| SqliteCacheStoreOptions` | — | 原生 `bun:sqlite` 持久化存储路径或配置（与 `store` 互斥） |
| `skip` | `(ctx: HttpContext) => boolean` | — | 按请求跳过缓存的谓词 |
| `now` | `() => number` | `Date.now` | 自定义毫秒时钟（用于单元测试） |
