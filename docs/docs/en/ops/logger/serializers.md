---
title: Custom Serializers
---

# Custom Serializers

Serializers run in **Stage 3 (before filters and redaction)**, keyed by top-level context field name. They project `Error`, `Request`, `Response`, or bulky domain entities into plain data before [Redaction & Sanitization](./redaction) (Stage 5) masks secrets and enforces structural caps.

```ts
export type LogSerializer = (value: unknown) => unknown;
```

---

## 1. Built-In Serializers (`serializeError` / `serializeRequest` / `serializeResponse`)

- `serializeError`: Bound to `"error"` by default; expands nested `cause` chains, `AggregateError.errors`, and custom enumerable properties.
- `serializeRequest`: Projects Web `Request` into `{ method, url, headers }` **without consuming the body stream**.
- `serializeResponse`: Projects Web `Response` into `{ status, statusText, headers }` **without consuming the body stream**.

```ts
import { createStructuredLogger, serializeRequest, serializeResponse } from "@sunxjs/logger";

const logger = createStructuredLogger({
  serializers: {
    // Non-destructively project Request/Response metadata
    req: serializeRequest,
    res: serializeResponse,
  },
});

// authorization / cookie / x-api-key headers are automatically redacted in Stage 5!
logger.info("Upstream call finished", {
  event: "upstream.call",
  req: outboundRequest,
  res: upstreamResponse,
});
```

---

## 2. Custom `LogSerializer` (Domain Entity Projection)

`LogSerializer` has signature `(value: unknown) => unknown` and runs in **Stage 3 (before filters and redaction)**, matched by top-level context key name.

- By default, the `"error"` key uses `serializeError` (which you can override via `serializers: { error: myErrorSerializer }`).
- Domain serializers let you log rich entities (such as an `Order` with 50 line items) as compact diagnostic summaries while still leaving sensitive fields to Stage 5 redaction:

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
    // Still flows through Stage 5 redaction rules automatically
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

## Next Steps

- [Redaction & Sanitization](./redaction) — Customize the 23 built-in secret keys, wildcard paths, custom `censor`, and structural caps.
- [Custom Transports & Formatters](./custom-extensions) — Build custom `LogTransport` and `LogFormat` plugins.
