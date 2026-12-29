// @sunxjs/transform-ignore
import type { HttpContext } from "@sunxjs/http";

export type WebhookSecret = string | Uint8Array;
export type WebhookPreset = "hmac" | "standard" | "stripe" | "github";
export type WebhookAlgorithm = "sha256" | "sha512";
export type WebhookEncoding = "hex" | "base64" | "base64url";

export interface WebhookContext {
  readonly verified: true;
  /** 参与 `timingSafeEqual` 验签的精确原始请求体字节。 */
  readonly rawBody: Uint8Array;
  /** 经重放时间窗口校验的秒级 Unix 时间戳（禁用时间戳头时为 `undefined`）。 */
  readonly timestamp: number | undefined;
  /** Webhook 投递/消息 ID（如 `webhook-id`、`x-webhook-id`、`x-github-delivery`）。 */
  readonly id: string | undefined;
  /** 验签命中的签名摘要文本。 */
  readonly signature: string;
  /** 命中的密钥在轮换列表中的索引（单密钥时恒为 `0`）。 */
  readonly matchedSecretIndex: number;
  /** 按 UTF-8 解码原始请求体文本（结果惰性缓存）。 */
  text(): string;
  /** 按 JSON 解析原始请求体（结果惰性缓存）。 */
  json<T = unknown>(): T;
}

export interface WebhookOptions {
  /** 单个密钥或按新到旧排列的多密钥轮换列表。 */
  readonly secret: WebhookSecret | readonly WebhookSecret[];
  /** 内置签名协议预设（默认 `"hmac"`；可选 `"standard"`、`"stripe"`、`"github"`）。 */
  readonly preset?: WebhookPreset;
  /** HMAC 哈希算法（默认 `"sha256"`）。 */
  readonly algorithm?: WebhookAlgorithm;
  /** 签名摘要编码格式（`"hmac"` / `"stripe"` / `"github"` 默认 `"hex"`，`"standard"` 默认 `"base64"`）。 */
  readonly encoding?: WebhookEncoding;
  /** 自定义签名请求头名。 */
  readonly signatureHeader?: string;
  /** 自定义时间戳请求头名；设为 `false` 可禁用时间戳提取与重放窗口检查。 */
  readonly timestampHeader?: string | false;
  /** 自定义事件 ID 请求头名。 */
  readonly idHeader?: string | false;
  /** 允许的最大时间戳偏差秒数（默认 `300` 秒，即 ±5 分钟；设为 `0` 在保留时间戳签名的同时跳过窗口判断）。 */
  readonly toleranceSec?: number;
  /** 允许的最大原始请求体字节数（默认 `5 MiB`）。 */
  readonly maxBytes?: number;
  /** 可选时钟函数（返回毫秒级 `Date.now()`，便于确定性测试）。 */
  readonly now?: () => number;
  /** 按请求跳过 Webhook 验签的谓词。 */
  readonly skip?: (ctx: HttpContext) => boolean;
  /**
   * 投递级防重放去重（防止同一签名或事件 ID 在容忍窗口内被并发双击或重放执行两次）：
   * - 默认 `true`（使用有界 LRU 内存存储，TTL 跟随 `toleranceSec` 且至少 300 秒）；
   * - 传 `false` 关闭内置去重；也可传入自定义 `WebhookReplayStore`（如 Redis）。
   */
  readonly replayProtection?: boolean | WebhookReplayStore;
  /** 内置内存重放表最大条目数，默认 `10_000`。 */
  readonly replayMaxEntries?: number;
}

export interface WebhookReplayStore {
  /** 原子占位指定重放键；返回 `true` 表示首次投递放行，`false` 表示重复投递/在途并发。 */
  claim(key: string, ttlMs: number): boolean | Promise<boolean>;
  /** 当下游处理抛出异常或返回 5xx 时释放占位，允许 Webhook 提供方安全重试。 */
  release(key: string): void | Promise<void>;
}

export interface SignWebhookInput {
  readonly secret: WebhookSecret;
  readonly payload: string | Uint8Array;
  readonly preset?: WebhookPreset;
  readonly algorithm?: WebhookAlgorithm;
  readonly encoding?: WebhookEncoding;
  readonly timestamp?: number;
  readonly id?: string;
  readonly signatureHeader?: string;
  readonly timestampHeader?: string | false;
  readonly idHeader?: string | false;
}

export interface SignedWebhookResult {
  readonly signature: string;
  readonly timestamp: number | undefined;
  readonly id: string | undefined;
  readonly headers: Record<string, string>;
}
