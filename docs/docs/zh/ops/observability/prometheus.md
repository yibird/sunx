---
title: Prometheus 指标
---

# Prometheus 指标

如果你的监控栈使用 Prometheus、VictoriaMetrics 或 Grafana Agent 定时拉取指标，完全不需要安装 `prom-client`——`@sunxjs/observability/prometheus` 内置了一个**零第三方依赖**的 **Prometheus text exposition 0.0.4** 内存注册表与渲染器。

---

## 一、配置项与方法参考

| 配置项 / 方法 | 类型 / 默认值 | 说明 |
|---|---|---|
| `prefix` | `string`（可选） | 全局指标前缀，自动清洗并以下划线拼接（如 `"orders_api"` + `"http.server.requests"` → `orders_api_http_server_requests`） |
| `buckets` | `readonly number[]` | 默认直方图分桶上界，默认 `DEFAULT_PROMETHEUS_BUCKETS`（`[5, 10, 25, 50, 100, 250, 500, 1000, 2500, 5000, 10000]` 毫秒），自动去重升序并忽略非有限值 |
| `histogramBuckets` | `Record<string, readonly number[]>` | 按指标名（支持原始点分名或清洗后的下划线名）覆盖分桶，例如为 `storage.operation.bytes` 设置字节分桶 |
| `defaultLabels` | `TelemetryAttributes` | 附加到所有导出时间序列的静态默认标签（如 `{ service: "orders-api", env: "prod" }`）；单次上报的同名标签优先级更高 |
| `maxSeries` | `number`（可选） | **防基数爆炸保护**：当唯一标签组合总数达到上限时，静默丢弃新增序列（已有序列继续更新），防止高基数拖垮内存；省略或 `<= 0` 表示不限制 |
| `maxSeriesPerMetric` | `number` | 默认 `2_000`；单个指标允许的唯一标签组合上限，防止单一指标吃光全局 `maxSeries` 配额 |
| `prometheus.gauge(name, value, attrs?)` | 方法 | 记录瞬时水位值（可升可降，如连接数、队列积压） |
| `prometheus.droppedSeriesCount` | `number` | 因超过 `maxSeries` 或 `maxSeriesPerMetric` 被丢弃的新序列累计数量（`reset()` 后归零） |
| `prometheus.render()` | `() => string` | 按码点字典序确定性渲染 Prometheus 0.0.4 文本快照，适合测试断言或自定义响应 |
| `prometheus.createHandler()` | `() => () => Response` | 返回开箱即用的 HTTP 处理器，固定附带 `Content-Type: text/plain; version=0.0.4; charset=utf-8`（`PROMETHEUS_CONTENT_TYPE`）与 `Cache-Control: no-store` |
| `prometheus.reset()` | `() => void` | 清空注册表中全部已采集序列，并恢复 `maxSeries` 配额 |

内置合规保护：
- 自动将点分/连字符指标名与标签名清洗为下划线格式（数字开头自动补 `_`）；
- 严格转义标签值中的 `\`、`"` 与 `\n`；
- 直方图自动保护保留标签 `le` 不被业务标签覆盖；
- 同名指标若先注册为 `counter` 再被当作 `histogram` 上报（或反之），静默忽略冲突写入，确保 `# TYPE` 声明始终合法。

---

## 二、在 `@sunxjs/http` 挂载 `/metrics` 端点

```ts
import { Controller, Get, HttpFactory } from "@sunxjs/http";
import { httpTelemetry } from "@sunxjs/observability/http";
import { createPrometheusTelemetry } from "@sunxjs/observability/prometheus";

export const prometheus = createPrometheusTelemetry({
  prefix: "orders_api",
  defaultLabels: {
    service: "orders-api",
    env: Bun.env.NODE_ENV ?? "development",
  },
  histogramBuckets: {
    // 字节类指标必须使用字节分桶，避免误用默认毫秒分桶
    "storage.operation.bytes": [512, 4_096, 32_768, 262_144, 1_048_576],
  },
  // 上限保护：防止业务侧误传高基数标签把进程内存打爆
  maxSeries: 5_000,
});

@Controller()
export class MetricsController {
  // 预创建处理器：自动携带 PROMETHEUS_CONTENT_TYPE 与 Cache-Control: no-store
  readonly #handle = prometheus.createHandler();

  @Get("/metrics")
  metrics(): Response {
    return this.#handle();
  }
}

// 挂载 HTTP 观测时务必忽略 /metrics 与探针路径，避免抓取流量污染业务指标
const app = await HttpFactory.create(AppModule);
app.use(
  httpTelemetry(prometheus, {
    ignore: (ctx) =>
      ctx.path === "/metrics" || ctx.path === "/livez" || ctx.path === "/readyz",
  }),
);
```

在单元测试或自检脚本里，可直接调用 `prometheus.render()` 检查纯文本快照：

```ts
const snapshot = prometheus.render();
console.log(snapshot);
```

---

## 三、真实输出示例与常用 PromQL 公式

发起业务请求后，访问 `GET /metrics` 返回的 Prometheus 0.0.4 文本节选如下：

```text
# TYPE orders_api_http_server_duration histogram
orders_api_http_server_duration_bucket{env="production",http_request_method="GET",http_response_outcome="success",http_response_status_code="200",http_route="/orders/:id",service="orders-api",le="5"} 0
orders_api_http_server_duration_bucket{env="production",http_request_method="GET",http_response_outcome="success",http_response_status_code="200",http_route="/orders/:id",service="orders-api",le="10"} 1
orders_api_http_server_duration_bucket{env="production",http_request_method="GET",http_response_outcome="success",http_response_status_code="200",http_route="/orders/:id",service="orders-api",le="+Inf"} 1
orders_api_http_server_duration_sum{env="production",http_request_method="GET",http_response_outcome="success",http_response_status_code="200",http_route="/orders/:id",service="orders-api"} 5.5232
orders_api_http_server_duration_count{env="production",http_request_method="GET",http_response_outcome="success",http_response_status_code="200",http_route="/orders/:id",service="orders-api"} 1

# TYPE orders_api_http_server_requests counter
orders_api_http_server_requests{env="production",http_request_method="GET",http_response_outcome="success",http_response_status_code="200",http_route="/orders/:id",service="orders-api"} 1
```

:::tip 常用核心 PromQL 面板公式

```text
# 1. 各路由最近 5 分钟每秒请求数（QPS）
sum by (http_route) (rate(orders_api_http_server_requests[5m]))

# 2. 各路由最近 5 分钟服务端 5xx/超时错误率
sum by (http_route) (rate(orders_api_http_server_errors[5m]))
/
sum by (http_route) (rate(orders_api_http_server_requests[5m]))

# 3. 各路由最近 5 分钟 P95 响应耗时（毫秒）
histogram_quantile(
  0.95,
  sum by (http_route, le) (rate(orders_api_http_server_duration_bucket[5m]))
)
```

:::

---

## 下一步

- [OpenTelemetry 适配](./opentelemetry) —— 接入分布式追踪、与 `@sunxjs/logger` 共享 `traceId`，或用 `composeTelemetry` 同时运行 Prometheus 与 OTel。
- [自定义观测后端](./custom-backend) —— 编写 StatsD / DogStatsD 或单测内存适配器。
