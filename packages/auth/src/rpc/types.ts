import type { RpcCallContext } from "@sunxjs/rpc";

export interface RpcAuthCookieOptions {
  readonly path?: string;
  readonly domain?: string;
  readonly maxAge?: number;
  readonly httpOnly?: boolean;
  readonly secure?: boolean;
  readonly sameSite?: "strict" | "lax" | "none";
}

export interface RpcAuthOptions {
  /** 提取令牌的请求头名称，默认 `"authorization"`。 */
  readonly header?: string;
  /** 认证方案前缀，默认 `"Bearer"`（大小写不敏感）；设为 `null` 或 `""` 直接读取整头。 */
  readonly scheme?: string | null;
  /** 可选 Cookie 名称（若配置则在请求头无令牌时回退解析 `Cookie` 头）。 */
  readonly cookieName?: string;
  /** 可选 HMAC-SHA256 签名密钥（支持密钥轮换数组），兼容 `@sunxjs/http` `CookieJar` 签名格式 `s:<value>.<mac>`。 */
  readonly cookieSecret?: string | readonly string[];
  /** 续期回写 / 清理 `Set-Cookie` 时的默认属性（默认 `{ httpOnly: true, sameSite: "lax", path: "/" }`）。 */
  readonly cookieOptions?: RpcAuthCookieOptions;
  /** 当滑动续期生效且令牌来自 Cookie 时是否同步回写 `Set-Cookie`，默认 `true`。 */
  readonly refreshCookieOnRenew?: boolean;
  /** 当 Cookie 令牌无效/过期/被踢/被顶时是否清理 Cookie，默认 `true`。 */
  readonly clearCookieOnUnauthorized?: boolean;
  /** 是否默认保护所有未声明 `{ auth: { public: true } }` 的 RPC 过程，默认 `false`。 */
  readonly defaultProtected?: boolean;
  /** 在公开过程上携带合法令牌时，是否顺带解析并挂载会话，默认 `true`。 */
  readonly resolveOptionalSession?: boolean;
  /** 跳过指定 RPC 调用的认证拦截（如健康检查过程）。 */
  readonly skip?: (ctx: RpcCallContext) => boolean;
}
