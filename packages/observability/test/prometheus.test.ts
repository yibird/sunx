import { expect, test } from "bun:test";
import { createCache } from "@sunxjs/cache";
import { createLogger, defineModule } from "@sunxjs/core";
import { createMailer, MemoryEmailTransport } from "@sunxjs/email";
import { defineController, HttpFactory, HttpModule } from "@sunxjs/http";
import { cacheTelemetry, emailTelemetry, httpTelemetry } from "../index.ts";
import {
  createPrometheusTelemetry,
  DEFAULT_PROMETHEUS_BUCKETS,
  PROMETHEUS_CONTENT_TYPE,
} from "../src/prometheus/index.ts";

test("createPrometheusTelemetry renders empty state, handler headers, counters and deterministic sorted output", async () => {
  const prom = createPrometheusTelemetry();
  expect(prom.render()).toBe("");

  const handler = prom.createHandler();
  const emptyRes = handler();
  expect(emptyRes.status).toBe(200);
  expect(emptyRes.headers.get("content-type")).toBe(PROMETHEUS_CONTENT_TYPE);
  expect(emptyRes.headers.get("content-type")).toBe("text/plain; version=0.0.4; charset=utf-8");
  expect(emptyRes.headers.get("cache-control")).toBe("no-store");
  expect(await emptyRes.text()).toBe("");

  // 故意乱序写入指标名与标签，验证输出按码点严格确定性排序
  prom.counter("z.metric-count", undefined, { "z.label": "1", "a-label": "2", skip: undefined });
  prom.counter("z.metric-count", 4, { "a-label": "2", "z.label": "1" });
  prom.counter("a.plain");
  prom.counter("a.plain", 2);
  prom.counter("5xx.responses", 1, { "0key": "val" });

  // 非法名称或非法计数（负数 / NaN / Infinity）静默忽略
  prom.counter("", 1);
  prom.counter("a.plain", -1);
  prom.counter("a.plain", Number.NaN);
  prom.counter("a.plain", Number.POSITIVE_INFINITY);

  expect(prom.render()).toBe(
    [
      "# TYPE _5xx_responses counter",
      '_5xx_responses{_0key="val"} 1',
      "",
      "# TYPE a_plain counter",
      "a_plain 3",
      "",
      "# TYPE z_metric_count counter",
      'z_metric_count{a_label="2",z_label="1"} 5',
      "",
    ].join("\n"),
  );

  const filledRes = handler();
  expect(await filledRes.text()).toBe(prom.render());

  // reset 清空全部序列
  prom.reset();
  expect(prom.render()).toBe("");
});

test("createPrometheusTelemetry renders cumulative histogram buckets with default and custom bounds", () => {
  expect(DEFAULT_PROMETHEUS_BUCKETS).toEqual([
    5, 10, 25, 50, 100, 250, 500, 1000, 2500, 5000, 10000,
  ]);

  // 1. 默认分桶
  const defaultProm = createPrometheusTelemetry();
  defaultProm.histogram("http.server.duration", 10, { method: "GET" });
  const defaultText = defaultProm.render();
  expect(defaultText).toContain("# TYPE http_server_duration histogram\n");
  expect(defaultText).toContain('http_server_duration_bucket{method="GET",le="5"} 0\n');
  expect(defaultText).toContain('http_server_duration_bucket{method="GET",le="10"} 1\n');
  expect(defaultText).toContain('http_server_duration_bucket{method="GET",le="10000"} 1\n');
  expect(defaultText).toContain('http_server_duration_bucket{method="GET",le="+Inf"} 1\n');
  expect(defaultText).toContain('http_server_duration_sum{method="GET"} 10\n');
  expect(defaultText).toContain('http_server_duration_count{method="GET"} 1\n');

  // 2. 自定义乱序/重复/含非法值的分桶、按指标名覆盖分桶、空分桶与 le 标签保护
  const prom = createPrometheusTelemetry({
    prefix: "sunx-app",
    buckets: [25, 5, 10, 10, Number.NaN, Number.POSITIVE_INFINITY],
    histogramBuckets: {
      "": [1, 2],
      "storage.operation.bytes": [100, 1000],
      "empty.hist": [],
    },
    defaultLabels: { env: "prod", le: "forbidden-default" },
  });

  // 观测值：先写 /b 再写 /a，验证同一 histogram 多标签序列按确定性字典序输出；
  // 5（命中边界 <=5）、12（命中 <=25）、50（超出最大桶仅计入 +Inf）
  prom.histogram("http.latency", 8, { route: "/b" });
  prom.histogram("http.latency", 5, { route: "/a", le: "forbidden-attr" });
  prom.histogram("http.latency", 12, { route: "/a" });
  prom.histogram("http.latency", 50, { route: "/a" });
  // 覆盖默认标签 env，并验证无基础标签情况
  prom.histogram("storage.operation.bytes", 250, { env: "staging" });
  prom.histogram("empty.hist", 7);

  // 非法名称或非有限观测值被忽略
  prom.histogram("", 10);
  prom.histogram("http.latency", Number.NaN);
  prom.histogram("http.latency", Number.NEGATIVE_INFINITY);

  expect(prom.render()).toBe(
    [
      "# TYPE sunx_app_empty_hist histogram",
      'sunx_app_empty_hist_bucket{env="prod",le="+Inf"} 1',
      'sunx_app_empty_hist_sum{env="prod"} 7',
      'sunx_app_empty_hist_count{env="prod"} 1',
      "",
      "# TYPE sunx_app_http_latency histogram",
      'sunx_app_http_latency_bucket{env="prod",route="/a",le="5"} 1',
      'sunx_app_http_latency_bucket{env="prod",route="/a",le="10"} 1',
      'sunx_app_http_latency_bucket{env="prod",route="/a",le="25"} 2',
      'sunx_app_http_latency_bucket{env="prod",route="/a",le="+Inf"} 3',
      'sunx_app_http_latency_sum{env="prod",route="/a"} 67',
      'sunx_app_http_latency_count{env="prod",route="/a"} 3',
      'sunx_app_http_latency_bucket{env="prod",route="/b",le="5"} 0',
      'sunx_app_http_latency_bucket{env="prod",route="/b",le="10"} 1',
      'sunx_app_http_latency_bucket{env="prod",route="/b",le="25"} 1',
      'sunx_app_http_latency_bucket{env="prod",route="/b",le="+Inf"} 1',
      'sunx_app_http_latency_sum{env="prod",route="/b"} 8',
      'sunx_app_http_latency_count{env="prod",route="/b"} 1',
      "",
      "# TYPE sunx_app_storage_operation_bytes histogram",
      'sunx_app_storage_operation_bytes_bucket{env="staging",le="100"} 0',
      'sunx_app_storage_operation_bytes_bucket{env="staging",le="1000"} 1',
      'sunx_app_storage_operation_bytes_bucket{env="staging",le="+Inf"} 1',
      'sunx_app_storage_operation_bytes_sum{env="staging"} 250',
      'sunx_app_storage_operation_bytes_count{env="staging"} 1',
      "",
    ].join("\n"),
  );

  // 无默认标签且无调用标签的直方图格式
  const unlabeled = createPrometheusTelemetry({ buckets: [10] });
  unlabeled.histogram("bare", 3);
  expect(unlabeled.render()).toBe(
    [
      "# TYPE bare histogram",
      'bare_bucket{le="10"} 1',
      'bare_bucket{le="+Inf"} 1',
      "bare_sum 3",
      "bare_count 1",
      "",
    ].join("\n"),
  );
});

test("createPrometheusTelemetry escapes label values strictly and guards against metric type conflicts", () => {
  const mutableDefaults: Record<string, string | undefined> = {
    service: "orders",
    ignored: undefined,
    "": "empty-key-ignored",
  };
  const prom = createPrometheusTelemetry({
    defaultLabels: mutableDefaults,
  });
  mutableDefaults.service = "mutated";

  prom.counter("events.total", 1, {
    note: 'line1\\slash\n"quoted"',
    "": "skip-empty",
  });
  // 同名指标先以 counter 注册后，再调用 histogram 应静默忽略，避免破坏 # TYPE
  prom.histogram("events.total", 42, { note: "conflict" });

  // 反之先以 histogram 注册，再调用 counter 同样忽略
  prom.histogram("latency.ms", 5);
  prom.counter("latency.ms", 1);

  const output = prom.render();
  expect(output).toContain('events_total{note="line1\\\\slash\\n\\"quoted\\"",service="orders"} 1');
  expect(output).not.toContain("# TYPE events_total histogram");
  expect(output).toContain("# TYPE latency_ms histogram");
  expect(output).not.toContain("# TYPE latency_ms counter");
});

test("createPrometheusTelemetry enforces maxSeries cardinality guard and restores capacity on reset", () => {
  const prom = createPrometheusTelemetry({ maxSeries: 3, buckets: [10] });

  // 占用 3 条序列：2 条 counter + 1 条 histogram
  prom.counter("req", 1, { route: "/a" });
  prom.counter("req", 1, { route: "/b" });
  prom.histogram("lat", 4, { route: "/a" });

  // 已存在的序列继续正常累加
  prom.counter("req", 2, { route: "/a" });
  prom.histogram("lat", 8, { route: "/a" });

  // 超出 maxSeries 的新标签组合与新指标均被丢弃，不产生空 # TYPE
  prom.counter("req", 1, { route: "/c" });
  prom.counter("brand.new.counter", 1, { route: "/x" });
  prom.histogram("lat", 2, { route: "/b" });
  prom.histogram("brand.new.hist", 2, { route: "/x" });

  const rendered = prom.render();
  expect(rendered).toContain('req{route="/a"} 3');
  expect(rendered).toContain('req{route="/b"} 1');
  expect(rendered).not.toContain('route="/c"');
  expect(rendered).not.toContain("brand_new_counter");
  expect(rendered).not.toContain('lat_count{route="/b"}');
  expect(rendered).not.toContain("brand_new_hist");
  expect(rendered).toContain('lat_count{route="/a"} 2');
  expect(rendered).toContain('lat_sum{route="/a"} 12');

  // reset 后恢复完整容量
  prom.reset();
  prom.counter("brand.new.counter", 1, { route: "/x" });
  expect(prom.render()).toContain('brand_new_counter{route="/x"} 1');

  // maxSeries <= 0 表示不限制
  const unlimited = createPrometheusTelemetry({ maxSeries: 0 });
  unlimited.counter("u", 1, { id: "1" });
  unlimited.counter("u", 1, { id: "2" });
  expect(unlimited.render()).toContain('u{id="2"} 1');
});

test("createPrometheusTelemetry integrates with HttpFactory, Cache and Mailer and serves /metrics", async () => {
  const prom = createPrometheusTelemetry({
    defaultLabels: { service: "demo" },
  });
  const metricsHandler = prom.createHandler();

  const cache = await createCache({
    observer: cacheTelemetry(prom, { namespace: "users" }),
  });
  const mailer = createMailer({
    transport: new MemoryEmailTransport(),
    from: "no-reply@sunx.dev",
    observer: emailTelemetry(prom),
  });

  const DemoController = defineController({ name: "DemoController", path: "/" }, (r) => {
    r.get("/ping", { name: "ping" }, async () => {
      await cache.set("k", "v");
      await cache.get("k");
      await mailer.send({ to: "alice@example.com", subject: "Hi", text: "Hello" });
      return { ok: true };
    });
    r.get("/metrics", { name: "metrics" }, () => metricsHandler());
  });

  const feature = defineModule({
    name: "PromIntegrationFeature",
    providers: [DemoController],
  });
  const root = defineModule({
    name: "PromIntegrationRoot",
    imports: [
      feature,
      HttpModule.forRoot({
        modules: [feature],
        server: { port: 0 },
      }),
    ],
  });

  const app = await HttpFactory.create(root, {
    logger: createLogger({ level: "silent" }),
  });
  app.use(
    httpTelemetry(prom, {
      ignore: (ctx) => ctx.route?.path === "/metrics",
    }),
  );

  try {
    const pingRes = await app.inject("/ping");
    expect(pingRes.status).toBe(200);

    const scrapeRes = await app.inject("/metrics");
    expect(scrapeRes.status).toBe(200);
    expect(scrapeRes.headers.get("content-type")).toBe(PROMETHEUS_CONTENT_TYPE);
    const body = await scrapeRes.text();

    expect(body).toContain("# TYPE http_server_requests counter");
    expect(body).toContain(
      'http_server_requests{http_request_method="GET",http_response_outcome="success",http_response_status_code="200",http_route="/ping",service="demo"} 1',
    );
    expect(body).toContain("# TYPE http_server_duration histogram");
    expect(body).toContain("# TYPE cache_operations counter");
    expect(body).toContain(
      'cache_operations{cache_namespace="users",cache_operation="get",cache_outcome="hit",service="demo"} 1',
    );
    expect(body).toContain("# TYPE email_operations counter");
    expect(body).toContain(
      'email_recipients{email_operation="send",email_outcome="success",email_transport="memory",service="demo"} 1',
    );
    // /metrics 被 ignore，不会污染 http_server_requests
    expect(body).not.toContain('http_route="/metrics"');
    // 绝不泄漏 PII 邮箱地址
    expect(body).not.toContain("alice@example.com");
  } finally {
    await app.close();
    await cache.close();
    await mailer.close();
  }
});

test("createPrometheusTelemetry trims trailing separators from prefix to avoid double underscores", () => {
  const withTrailing = createPrometheusTelemetry({ prefix: "saas_" });
  withTrailing.counter("http.server.requests", 2);
  withTrailing.histogram("http.server.duration", 12);

  const withoutTrailing = createPrometheusTelemetry({ prefix: "saas" });
  withoutTrailing.counter("http.server.requests", 2);

  const multiSep = createPrometheusTelemetry({ prefix: "saas___" });
  multiSep.counter("_internal.hits", 1);

  const out = withTrailing.render();
  expect(out).toContain("# TYPE saas_http_server_requests counter");
  expect(out).toContain("saas_http_server_requests 2");
  expect(out).toContain("# TYPE saas_http_server_duration histogram");
  expect(out).not.toContain("saas__");
  expect(withoutTrailing.render()).toContain("saas_http_server_requests 2");
  expect(multiSep.render()).toContain("saas_internal_hits 1");
});
