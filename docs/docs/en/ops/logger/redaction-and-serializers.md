---
title: Redaction, Sanitization & Serializers
---

# Redaction, Sanitization & Serializers

Many logging libraries run redaction and safe-cloning as two separate deep passes—wasting CPU and often missing secrets nested inside custom `Error` properties. `@sunxjs/logger` pairs **Stage 3 (Serializers)** with **Stage 5 (Single-Pass DFS Sanitizer)**:

1. **Stage 3**: Projects `Error`, `Request`, `Response`, or bulky domain entities into plain data;
2. **Stage 5**: Executes a **single depth-first pass** that simultaneously handles secret redaction, true cycle detection, structural caps, and non-JSON type conversion.

---

## 1. 23 Built-In Secret Keys (`DEFAULT_MASK_FIELDS`)

Redaction is **enabled by default** (pass `mask: false` to opt out). `DEFAULT_MASK_FIELDS` covers 23 common credential, auth header, cookie, payment, and PII key names:

| Category | Built-In Redacted Keys |
|---|---|
| Credentials & Keys | `password`, `passwd`, `pwd`, `passphrase`, `secret`, `token`, `accessToken`, `refreshToken`, `idToken`, `apiKey`, `privateKey` |
| Auth & Session Headers | `authorization`, `proxy-authorization`, `cookie`, `set-cookie`, `x-api-key`, `x-auth-token` |
| Payment & Identity | `creditCard`, `cardNumber`, `cvv`, `cvc`, `ssn`, `pin` |

:::tip Zero False Positives

Key matching is **case-insensitive and ignores `-` and `_`**—so `api_key`, `API-Key`, and `apiKey` all match reliably. Because matching is **exact key matching** (not substring), safe metric fields like `tokenCount` and `passwordAgeDays` are **never** falsely redacted.

:::

---

## 2. `LogMaskOptions` & `LogSanitizeOptions` Reference

### `LogMaskOptions`

| Option | Type | Default | Description |
|---|---|---|---|
| `includeDefaults` | `boolean` | `true` | Keep the 23 built-in `DEFAULT_MASK_FIELDS` |
| `fields` | `readonly string[]` | `[]` | Additional exact key names to redact (case and `-`/`_` insensitive) |
| `paths` | `readonly string[]` | `[]` | Dot-paths with linear-time wildcards (`*` = one segment, `**` = zero or more segments; ReDoS-safe) |
| `patterns` | `readonly RegExp[]` | `[]` | Key regexes (automatically stripped of `g`/`y` flags to prevent `lastIndex` drift) |
| `replacement` | `string` | `"[REDACTED]"` | Default static replacement string |
| `censor` | `(value: unknown, path: string, key: string) => unknown` | `undefined` | Custom partial-masking callback (takes precedence over `replacement`; falls back safely if it throws) |

### `LogSanitizeOptions`

| Option | Type | Default | Description |
|---|---|---|---|
| `maxDepth` | `number` | `8` | Maximum nesting depth; deeper values become `"[MaxDepth]"` |
| `maxStringLength` | `number` | `16384` | Maximum string length; longer strings truncate with `"...[truncated]"` |
| `maxArrayLength` | `number` | `100` | Maximum items in arrays / `Set`; overflow appends `"...(+N more)"` |
| `maxKeys` | `number` | `100` | Maximum keys in objects / `Map`; overflow appends `"...truncatedKeys": N` |

### Example: Combining 4 Rule Types + Partial Masking (`censor`)

```ts
import { createStructuredLogger, MemoryTransport } from "@sunxjs/logger";

const memory = new MemoryTransport();

const logger = createStructuredLogger({
  transports: [memory],
  mask: {
    // Keep all 23 built-in secret keys
    includeDefaults: true,
    // 1. Additional exact business secret keys
    fields: ["idCard", "bankAccount"],
    // 2. Dot-path wildcards: * matches one segment, ** matches any depth
    paths: [
      "headers.x-internal-secret",
      "customers.*.phone",
      "customers.*.email",
      "**.privateNotes",
    ],
    // 3. Regex matching on key names (g/y flags stripped automatically)
    patterns: [/secret$/i, /passwd/i],
    // 4. Static fallback replacement
    replacement: "[REDACTED]",
    // 5. Partial masking: keep phone prefix/suffix and email domain
    censor: (value, _path, key) => {
      if (typeof value !== "string") return "[REDACTED]";

      if (key === "phone" && /^1\d{10}$/.test(value)) {
        return `${value.slice(0, 3)}****${value.slice(-4)}`;
      }
      if (key === "email" && value.includes("@")) {
        const [local, domain] = value.split("@");
        return `${local![0] ?? "*"}***@${domain}`;
      }
      return "[REDACTED]";
    },
  },
  // Structural safety caps to protect the log pipeline from oversized payloads
  sanitize: {
    maxDepth: 8,
    maxStringLength: 16384,
    maxArrayLength: 100,
    maxKeys: 100,
  },
});

logger.info("Customer profile synced", {
  event: "customer.synced",
  tokenCount: 5, // Safe metric field: never redacted
  api_key: "sk_live_999", // Matches built-in apiKey -> "[REDACTED]"
  customers: [
    {
      phone: "13800138000",     // -> "138****8000"
      email: "alice@acme.dev",  // -> "a***@acme.dev"
      privateNotes: "VIP note", // Matches **.privateNotes -> "[REDACTED]"
    },
  ],
});
```

---

## 3. Shared References (DAG) vs True Cycles

Naive cycle detectors use a global `seen` set—so when the same plain object appears under two sibling keys (a DAG), the second occurrence is falsely replaced with `"[Circular]"`.

`@sunxjs/logger` tracks an **ancestor-stack `WeakSet`** (`add` on enter, `delete` in `finally`), distinguishing shared references from real cycles:

```ts
const sharedAddress = { city: "Shanghai", zip: "200000" };
const cyclicNode: Record<string, unknown> = { id: 1 };
cyclicNode.self = cyclicNode; // True cycle

logger.info("Order checked", {
  billingAddress: sharedAddress,  // Full object { city: "Shanghai", zip: "200000" }
  shippingAddress: sharedAddress, // Also full object, never falsely marked "[Circular]"
  graph: cyclicNode,              // { id: 1, self: "[Circular]" }
});
```

---

## 4. Non-JSON Native Types & Standalone `createSanitizer()`

Stage 5 safely converts every non-JSON JavaScript value so `JSON.stringify` never throws:

| Input Type | Sanitized Output |
|---|---|
| `Date` | ISO 8601 string (invalid dates become `"Invalid Date"`) |
| `RegExp` / `URL` | String (`URL` respects `maxStringLength`) |
| `BigInt` / `Symbol` | `.toString()` string |
| `NaN` / `Infinity` / `-Infinity` | String representation (finite numbers stay numbers) |
| `Function` | `"[Function: fnName]"` or `"[Function]"` |
| `Uint8Array` / `ArrayBuffer` / `ArrayBufferView` | `"[Binary N bytes]"` |
| `Map` | Plain object (also subject to `mask` rules and `maxKeys`) |
| `Set` | Array (also subject to `maxArrayLength`) |
| `Error` / `AggregateError` | Expanded via `serializeError()` (`name`, `message`, `code`, `stack`, `cause` chain, `errors`, custom enumerable props) |

You can also reuse the same sanitizer outside logging (for audit tables or webhook inspectors) via `createSanitizer()`:

```ts
import { createSanitizer } from "@sunxjs/logger";

const sanitizer = createSanitizer({
  mask: { fields: ["idCard"] },
  sanitize: { maxDepth: 6, maxStringLength: 4096 },
});

const safePayload = sanitizer.sanitize({
  idCard: "310101199001011234",
  amount: 9900n, // BigInt safely becomes "9900"
});
// => { idCard: "[REDACTED]", amount: "9900" }
```

---

## 5. Built-In Serializers (`serializeError` / `serializeRequest` / `serializeResponse`)

Serializers run in **Stage 3** keyed by top-level context field name:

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

## Next Steps

- [Distributed Tracing & ALS Context](./tracing-and-context) — Propagate `traceId`, `spanId`, `requestId`, and user context across HTTP, Queue, Schedule, and Email.
- [Custom Extensions, Errors & Testing](./custom-extensions) — Author custom domain serializers and log sampling filters.
