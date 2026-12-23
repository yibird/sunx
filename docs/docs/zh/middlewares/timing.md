# Server-Timing 计时 (`@sunxjs/http-timing`)

`@sunxjs/http-timing` 基于 `Bun.nanoseconds()` 记录亚微秒级请求总耗时与自定义操作跨度，输出浏览器 Chrome / Safari / Firefox DevTools Network Timing 面板原生可见的标准 W3C `Server-Timing` 响应头。

标记 `sync: true`：在同步路由上完整保留零 `Promise` 同步快速路径。

## 安装

```bash
bun add @sunxjs/http-timing
```

## API

### `timing(options?: TimingOptions): HttpMiddleware`

| 选项 | 类型 | 默认值 | 说明 |
| --- | --- | --- | --- |
| `total` | `boolean` | `true` | 是否自动记录整个请求总耗时 |
| `totalName` | `string` | `"total"` | 总耗时指标名（须为合法 RFC 9110 token） |
| `totalDescription` | `string` | `"Total"` | 总耗时描述（设为 `""` 省略 `desc`） |
| `autoEnd` | `boolean` | `true` | 响应结束时自动闭合未调用 `endTime()` 的跨度 |
| `precision` | `number` | `4` | 毫秒小数位精度（`0..6` 整数） |
| `enabled` | `boolean \| ((ctx: HttpContext) => boolean)` | `true` | 按请求动态启停 `Server-Timing` 输出 |
| `crossOrigin` | `boolean \| string` | `undefined` | 设置 `Timing-Allow-Origin`（`true` 为 `"*"` 或指定源） |

### 导出打点函数

- `startTime(ctx, name, description?)`: 启动命名计时跨度。
- `endTime(ctx, name): number | undefined`: 结束计时跨度并返回毫秒耗时。
- `setMetric(ctx, name, description)` / `setMetric(ctx, name, duration?, description?)`: 直接写入一条自定义指标。
- `wrapTime<T>(ctx, name, fn, description?): T`: 包装同步/异步操作自动计时（同步返回时零 `Promise` 分配）。

## 具体例子

### 基础：全局挂载并在控制器中打点

```ts
import { Controller, Get, HttpModule, type RouteContext } from "@sunxjs/http";
import { endTime, setMetric, startTime, timing, wrapTime } from "@sunxjs/http-timing";

export const http = HttpModule.forRoot({
  middleware: [
    timing({
      precision: 4,
      crossOrigin: true,
    }),
  ],
});

@Controller("/orders")
export class OrdersController {
  @Get("/:id")
  async getOrder(ctx: RouteContext) {
    setMetric(ctx, "cache", "MISS");

    startTime(ctx, "db", "Load Order");
    const order = await loadOrder(ctx.params.id);
    endTime(ctx, "db");

    return wrapTime(ctx, "serialize", () => ({ order }), "Serialize DTO");
  }
}
```

典型响应头输出：

```http
HTTP/1.1 200 OK
content-type: application/json
timing-allow-origin: *
server-timing: cache;desc="MISS", db;dur=12.4831;desc="Load Order", serialize;dur=0.0412;desc="Serialize DTO", total;dur=12.6904;desc="Total"
```

### 进阶：仅在调试请求或开发环境输出

```ts
import { timing } from "@sunxjs/http-timing";

export const debugTiming = timing({
  enabled: (ctx) =>
    process.env.NODE_ENV !== "production" || ctx.headers.get("x-debug-timing") === "1",
  totalName: "app",
  totalDescription: "App Total",
  precision: 2,
});
```
