// @sunxjs/transform-ignore
import { HttpDefinitionError, type HttpContext } from "@sunxjs/http";

export type ProxyTarget =
  string | URL | ((ctx: HttpContext) => string | URL | Promise<string | URL>);

export type ProxyHeaderMutations =
  | Readonly<Record<string, string | null>>
  | ((ctx: HttpContext) => Readonly<Record<string, string | null>>);

export type ProxyResponseHeaderMutations =
  | Readonly<Record<string, string | null>>
  | ((res: Response, ctx: HttpContext) => Readonly<Record<string, string | null>>);

export interface ProxyOptions {
  /** 上游目标服务地址（如 `"http://127.0.0.1:4001"`）或按请求动态解析函数（动态模式必须配合 `allowedOrigins`）。 */
  readonly target: ProxyTarget;
  /**
   * SSRF 源白名单（如 `["http://users.internal:4001", "http://orders.internal:4002"]`）。
   * 静态 `target` 默认自动锁定为该 `target` 的 `origin`；动态 `target` 函数模式下为必填项。
   */
  readonly allowedOrigins?: readonly string[];
  /** 仅代理匹配该路径前缀的请求（默认 `"/"`；未命中请求走零 `Promise` 同步快速路径透传给本地路由）。 */
  readonly prefix?: string;
  /** 转发至上游前是否剥离 `prefix` 前缀（默认 `false`）。 */
  readonly stripPrefix?: boolean;
  /** 自定义路径（可含查询串）重写函数，不允许改写协议或目标主机源。 */
  readonly rewrite?: (path: string, ctx: HttpContext) => string;
  /** 上游网关超时时间（毫秒，默认 `30_000`；超时返回 `504 Gateway Timeout`，设为 `0` 禁用代理层独立超时）。 */
  readonly timeoutMs?: number;
  /** 是否附加 `X-Forwarded-For` / `Proto` / `Host` / `Port`（及 `Prefix`）头（默认 `true`）。 */
  readonly xfwd?: boolean;
  /** 是否信任并追加客户端已携带的 `X-Forwarded-*` 链（默认 `false`，直接基于 `ctx.ip` 覆盖以防伪造）。 */
  readonly trustProxyChain?: boolean;
  /** 是否将上游请求的 `Host` 头替换为目标源 `host`（默认 `true`）。 */
  readonly changeOrigin?: boolean;
  /** 是否将上游 `3xx` 响应 `Location` 中的上游内部源重写回当前网关地址（默认 `true`）。 */
  readonly rewriteLocation?: boolean;
  /** 注入或删除（设为 `null`）转发给上游的请求头。 */
  readonly headers?: ProxyHeaderMutations;
  /** 注入或删除（设为 `null`）返回给客户端的响应头。 */
  readonly responseHeaders?: ProxyResponseHeaderMutations;
  /** 按请求跳过反向代理并同步交由下游路由处理的谓词。 */
  readonly skip?: (ctx: HttpContext) => boolean;
}

const ALLOWED_KEYS = [
  "target",
  "allowedOrigins",
  "prefix",
  "stripPrefix",
  "rewrite",
  "timeoutMs",
  "xfwd",
  "trustProxyChain",
  "changeOrigin",
  "rewriteLocation",
  "headers",
  "responseHeaders",
  "skip",
] as const;

export function assertOptionKeys(options: unknown): void {
  if (!options || typeof options !== "object" || Array.isArray(options)) {
    throw new HttpDefinitionError("proxy options must be an object.");
  }
  for (const key of Object.keys(options)) {
    if (!(ALLOWED_KEYS as readonly string[]).includes(key)) {
      throw new HttpDefinitionError(`proxy: unknown option "${key}".`);
    }
  }
}
