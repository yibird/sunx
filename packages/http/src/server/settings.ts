/**
 * 信任代理配置，决定 `ctx.ip` 是否以及如何解析 `x-forwarded-for` 请求头：
 * - `false` / 省略（默认）：忽略转发头，直接使用底层连接地址；
 * - `true`：信任全部代理，取 `x-forwarded-for` 首个非空地址；
 * - 非负整数 `N`：信任最后 `N` 跳代理；
 * - `readonly string[]`：仅当直连对端 IP 在白名单中时，从右向左跳过可信代理取首个客户端 IP；
 * - `(remoteAddress: string, request: Request) => boolean`：自定义可信代理判定函数。
 */
export type TrustedProxiesOption =
  | boolean
  | number
  | readonly string[]
  | ((remoteAddress: string, request: Request) => boolean);

/** 透传给底层 `Bun.serve()` 的监听与协议配置选项。 */
export interface HttpServerSettings {
  /** 监听端口（0–65535，0 表示由系统分配随机空闲端口）；默认 3000。 */
  readonly port?: number;
  /** 绑定主机名或 IP 地址（如 `"127.0.0.1"`、`"0.0.0.0"`）。 */
  readonly hostname?: string;
  /** HTTPS/TLS 证书与密钥配置。 */
  readonly tls?: Bun.TLSOptions;
  /** 空闲连接超时时间（秒），透传给 Bun。 */
  readonly idleTimeout?: number;
  /** 允许的最大请求体字节数，超过后由 Bun 直接拒绝。 */
  readonly maxRequestBodySize?: number;
  /** 是否开启 Bun 开发模式调试响应；生产环境建议关闭。 */
  readonly development?: boolean;
  /** 信任代理配置，用于从 `x-forwarded-for` 解析 `ctx.ip`。 */
  readonly trustedProxies?: TrustedProxiesOption;
}
