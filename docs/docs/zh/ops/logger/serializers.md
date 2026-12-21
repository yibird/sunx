---
title: 自定义序列化器
---

# 自定义序列化器

序列化器在管线 **Stage 3（Filter 与脱敏之前）**运行，按顶层上下文键名触发，负责把 `Error`、`Request`、`Response` 或庞大的领域对象投影为纯数据，再交由 [脱敏与清洗](./redaction)（Stage 5）统一完成敏感键掩码与防爆截断。

```ts
export type LogSerializer = (value: unknown) => unknown;
```

---

## 一、内置序列化器（`serializeError` / `serializeRequest` / `serializeResponse`）

- `serializeError`：默认绑定到 `"error"` 键，递归展开 `cause` 链、`AggregateError.errors` 和自定义可枚举属性（例如业务错误码 `code`、`statusCode`）。
- `serializeRequest`：将 Web 标准 `Request` 投影为 `{ method, url, headers }`，**绝不消费 `body` 流**。
- `serializeResponse`：将 Web 标准 `Response` 投影为 `{ status, statusText, headers }`，**绝不消费 `body` 流**。

```ts
import { createStructuredLogger, serializeRequest, serializeResponse } from "@sunxjs/logger";

const logger = createStructuredLogger({
  serializers: {
    // 投影 Request/Response 元数据，保留 body 流供后续业务读取
    req: serializeRequest,
    res: serializeResponse,
  },
});

// headers 中的 authorization / cookie / x-api-key 会在紧接着的 Stage 5 自动脱敏！
logger.info("Upstream call finished", {
  event: "upstream.call",
  req: outboundRequest,
  res: upstreamResponse,
});
```

---

## 二、自定义 `LogSerializer`（领域对象瘦身投影）

`LogSerializer` 的签名是 `(value: unknown) => unknown`，在 **Stage 3（Filter 与脱敏之前）**运行，按上下文顶层键名匹配。

- 默认会对 `"error"` 键启用 `serializeError`（你也可以在 `serializers: { error: myErrorSerializer }` 中覆盖）。
- 业务上很适合给庞大的领域实体（比如带着 50 个商品明细的 `order` 或完整数据库行 `user`）配一个投影序列化器，只记录排障需要的核心字段，把敏感字段照常留给 Stage 5 脱敏：

```ts
import {
  createStructuredLogger,
  serializeRequest,
  serializeResponse,
  type LogSerializer,
} from "@sunxjs/logger";

interface OrderEntity {
  id: string;
  status: string;
  totalCents: number;
  items: readonly unknown[];
  customerPhone: string;
}

const serializeOrder: LogSerializer = (value) => {
  if (!value || typeof value !== "object") return value;
  const order = value as Partial<OrderEntity>;
  return {
    id: order.id,
    status: order.status,
    totalCents: order.totalCents,
    itemCount: Array.isArray(order.items) ? order.items.length : 0,
    // 仍可交给 Stage 5 脱敏器统一掩码
    phone: order.customerPhone,
  };
};

const logger = createStructuredLogger({
  serializers: {
    req: serializeRequest,
    res: serializeResponse,
    order: serializeOrder,
  },
});

const fullOrderEntity: OrderEntity = {
  id: "ord_2026",
  status: "paid",
  totalCents: 19900,
  items: [{ sku: "SKU-1", qty: 2 }],
  customerPhone: "13800138000",
};

logger.info("Order settled", { event: "order.settled", order: fullOrderEntity });
```

---

## 下一步

- [脱敏与清洗](./redaction) —— 配置 23 项内置敏感键、路径通配符、自定义 `censor` 与防爆清洗上限。
- [自定义传输器与格式化](./custom-extensions) —— 编写自定义 `LogTransport` 与 `LogFormat`。
