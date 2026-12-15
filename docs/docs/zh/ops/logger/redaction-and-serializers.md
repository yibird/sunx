---
title: 脱敏清洗与序列化器
---

# 脱敏清洗与序列化器

很多日志库会把“敏感字段脱敏”和“安全清洗”拆成两趟深拷贝，既消耗 CPU 又容易漏掉嵌套在 `Error` 自定义属性里的隐私数据。`@sunxjs/logger` 在管线 **Stage 3（序列化器）** 与 **Stage 5（单趟深度优先清洗）** 协同完成：

1. **Stage 3**：将 `Error`、`Request`、`Response` 或庞大的业务领域对象投影为纯数据；
2. **Stage 5**：用**单趟深度优先遍历**一次性完成敏感字段脱敏、真循环引用检测、深度/长度/键数防爆截断以及非 JSON 原生类型转换。

---

## 一、开箱即用的 23 项内置敏感字段（`DEFAULT_MASK_FIELDS`）

脱敏功能默认开启（仅当你显式传 `mask: false` 时关闭）。内置的 `DEFAULT_MASK_FIELDS` 覆盖了 23 个最常见的凭据、认证头、Cookie、银行卡与个人隐私键名：

| 类别 | 内置脱敏键名 |
|---|---|
| 凭据与密钥 | `password`、`passwd`、`pwd`、`passphrase`、`secret`、`token`、`accessToken`、`refreshToken`、`idToken`、`apiKey`、`privateKey` |
| 认证与会话头 | `authorization`、`proxy-authorization`、`cookie`、`set-cookie`、`x-api-key`、`x-auth-token` |
| 支付与个人身份 | `creditCard`、`cardNumber`、`cvv`、`cvc`、`ssn`、`pin` |

:::tip 零误杀匹配规则

键名匹配**大小写不敏感，且自动忽略 `-` 与 `_`**——例如 `api_key`、`API-Key`、`apiKey` 都会精准命中；同时由于采用**精确键名匹配**，`tokenCount`、`passwordAgeDays` 这类安全的统计字段**零误杀**。

:::

---

## 二、`LogMaskOptions` 与 `LogSanitizeOptions` 完整配置

### `LogMaskOptions` 选项

| 选项 | 类型 | 默认值 | 说明 |
|---|---|---|---|
| `includeDefaults` | `boolean` | `true` | 是否保留内置 23 项 `DEFAULT_MASK_FIELDS` |
| `fields` | `readonly string[]` | `[]` | 追加需要精确脱敏的键名（大小写及 `-` / `_` 无关） |
| `paths` | `readonly string[]` | `[]` | 点分路径与线性时间通配符（`*` 匹配单段，`**` 匹配零或多段，无 ReDoS 风险） |
| `patterns` | `readonly RegExp[]` | `[]` | 键名正则（内部自动剥离 `g`/`y` 标志，避免重复匹配时 `lastIndex` 漂移） |
| `replacement` | `string` | `"[REDACTED]"` | 命中脱敏规则时的默认静态替换文本 |
| `censor` | `(value: unknown, path: string, key: string) => unknown` | `undefined` | 自定义部分脱敏回调（优先于 `replacement`；若回调内部抛错会自动安全回退到 `replacement`） |

### `LogSanitizeOptions` 选项

| 选项 | 类型 | 默认值 | 说明 |
|---|---|---|---|
| `maxDepth` | `number` | `8` | 最大递归深度，超出输出 `"[MaxDepth]"` |
| `maxStringLength` | `number` | `16384` | 单字符串最大长度，超出截断并追加 `"...[truncated]"` |
| `maxArrayLength` | `number` | `100` | 数组 / `Set` 最大保留元素数，超出追加 `"...(+N more)"` |
| `maxKeys` | `number` | `100` | 普通对象 / `Map` 最大保留键数，超出附加 `"...truncatedKeys": N` |

### 示例：组合 4 类脱敏规则 + 自定义部分脱敏（手机号 / 邮箱）

```ts
import { createStructuredLogger, MemoryTransport } from "@sunxjs/logger";

const memory = new MemoryTransport();

const logger = createStructuredLogger({
  transports: [memory],
  mask: {
    // 保留 23 项内置敏感键（password、authorization、cookie 等）
    includeDefaults: true,
    // 1. 追加业务敏感键名（大小写与 -/_ 无关）
    fields: ["idCard", "bankAccount"],
    // 2. 点分路径通配：* 匹配单层，** 匹配任意深度的子路径
    paths: [
      "headers.x-internal-secret",
      "customers.*.phone",
      "customers.*.email",
      "**.privateNotes",
    ],
    // 3. 键名正则匹配（自动剥离 g/y 标志）
    patterns: [/secret$/i, /passwd/i],
    // 4. 默认静态替换文本
    replacement: "[REDACTED]",
    // 5. 自定义部分脱敏：手机号保留前 3 后 4，邮箱保留首字母与域名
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
  // 防爆清洗上限：防止恶意或异常大对象打爆日志管线
  sanitize: {
    maxDepth: 8,
    maxStringLength: 16384,
    maxArrayLength: 100,
    maxKeys: 100,
  },
});

logger.info("Customer profile synced", {
  event: "customer.synced",
  tokenCount: 5, // 安全统计字段：精确键名匹配，绝不误杀
  api_key: "sk_live_999", // 命中内置 apiKey -> "[REDACTED]"
  customers: [
    {
      phone: "13800138000",     // -> "138****8000"
      email: "alice@acme.dev",  // -> "a***@acme.dev"
      privateNotes: "VIP 客户", // 命中 **.privateNotes -> "[REDACTED]"
    },
  ],
});
```

---

## 三、共享引用（DAG）vs 真实循环引用

不少日志工具使用全局 `seen.has(obj)` 去重集合做防循环，结果只要同一个普通对象同时挂在两个字段下（DAG 共享引用），第二个就会被误标成 `"[Circular]"`。

`@sunxjs/logger` 使用**祖先栈 `WeakSet`**（进入节点时 `add`，递归结束 `finally` 时 `delete`），精准区分共享引用与真循环引用：

```ts
const sharedAddress = { city: "Shanghai", zip: "200000" };
const cyclicNode: Record<string, unknown> = { id: 1 };
cyclicNode.self = cyclicNode; // 真正的循环引用

logger.info("Order checked", {
  billingAddress: sharedAddress,  // 完整输出 { city: "Shanghai", zip: "200000" }
  shippingAddress: sharedAddress, // 同样完整输出，绝不误标为 "[Circular]"
  graph: cyclicNode,              // 安全输出 { id: 1, self: "[Circular]" }
});
```

---

## 四、非 JSON 原生类型自动转换与独立 `createSanitizer()`

Stage 5 自动处理所有 JavaScript 非 JSON 原生值，避免 `JSON.stringify` 抛错或丢失诊断信息：

| 原始类型 | 清洗后的安全输出 |
|---|---|
| `Date` | ISO 8601 字符串（非法日期输出 `"Invalid Date"`） |
| `RegExp` / `URL` | 字符串（`URL` 按 `maxStringLength` 截断） |
| `BigInt` / `Symbol` | `.toString()` 字符串 |
| `NaN` / `Infinity` / `-Infinity` | 字符串形式（普通有限数字保留原值） |
| `Function` | `"[Function: fnName]"` 或 `"[Function]"` |
| `Uint8Array` / `ArrayBuffer` / `ArrayBufferView` | `"[Binary N bytes]"` |
| `Map` | 普通对象（同样受 `mask` 规则与 `maxKeys` 保护） |
| `Set` | 数组（同样受 `maxArrayLength` 保护） |
| `Error` / `AggregateError` | 经 `serializeError()` 展开 `name`、`message`、`code`、`stack`、`cause` 链、`errors` 与自定义可枚举属性 |

如果你希望在日志系统之外（例如审计日志入库、Webhook 调试面板）复用同一套脱敏与防爆清洗逻辑，可以直接调用导出的 `createSanitizer()`：

```ts
import { createSanitizer } from "@sunxjs/logger";

const sanitizer = createSanitizer({
  mask: { fields: ["idCard"] },
  sanitize: { maxDepth: 6, maxStringLength: 4096 },
});

const safePayload = sanitizer.sanitize({
  idCard: "310101199001011234",
  amount: 9900n, // BigInt 安全转为 "9900"
});
// => { idCard: "[REDACTED]", amount: "9900" }
```

---

## 五、内置序列化器（`serializeError` / `serializeRequest` / `serializeResponse`）

序列化器在 **Stage 3** 运行，按顶层上下文键名触发：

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

## 下一步

- [全链路追踪与 ALS 上下文](./tracing-and-context) —— 让 `traceId` / `spanId` / `requestId` 与业务字段自动穿透 HTTP、Queue、Schedule 和 Email。
- [自定义扩展、错误体系与契约测试](./custom-extensions) —— 编写自定义领域对象序列化器与采样过滤器。
