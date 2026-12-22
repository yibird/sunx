// @sunxjs/transform-ignore
import {
  ForbiddenError,
  HttpDefinitionError,
  type HttpContext,
  type HttpMiddleware,
  type HttpSyncNext,
} from "@sunxjs/http";
import { compileIpMatcher } from "./src/matcher.ts";

export { type CompiledIpMatcher, compileIpMatcher } from "./src/matcher.ts";

export interface IpFilterOptions {
  /** 白名单 IP 或 CIDR 列表（配置后，未命中的 IP 一律拒绝）。 */
  readonly allow?: readonly string[];
  /** 黑名单 IP 或 CIDR 列表（优先级高于 `allow`，命中即拒绝）。 */
  readonly deny?: readonly string[];
  /** 当 `ctx.ip` 为 `undefined` 且仅配置了 `deny` 时是否一并拒绝（默认 `false`；配置了 `allow` 时未知 IP 始终拒绝）。 */
  readonly denyUnknown?: boolean;
  /** 自定义提取客户端 IP 的回调（默认读取经过 `trustedProxies` 解析后的 `ctx.ip`）。 */
  readonly getIp?: (ctx: HttpContext) => string | undefined;
  /** 按请求动态跳过 IP 过滤的谓词。 */
  readonly skip?: (ctx: HttpContext) => boolean;
  /** 拒绝时抛出的 `403` 错误消息（默认 `"Forbidden"`）。 */
  readonly message?: string;
  /** 自定义拒绝响应工厂。 */
  readonly onDeny?: (ip: string | undefined, ctx: HttpContext) => Response | Promise<Response>;
}

const ALLOWED_KEYS = [
  "allow",
  "deny",
  "denyUnknown",
  "getIp",
  "skip",
  "message",
  "onDeny",
] as const;

function assertOptionKeys(options: unknown): void {
  if (!options || typeof options !== "object" || Array.isArray(options)) {
    throw new HttpDefinitionError("ipFilter options must be an object.");
  }
  for (const key of Object.keys(options)) {
    if (!(ALLOWED_KEYS as readonly string[]).includes(key)) {
      throw new HttpDefinitionError(`ipFilter: unknown option "${key}".`);
    }
  }
}

/**
 * 纳秒级 IP / CIDR 黑白名单过滤中间件（支持 IPv4 32 位无符号掩码、IPv6 128 位 `BigInt` 掩码与 `::ffff:a.b.c.d` 自动规范化）。
 * 标记 `sync: true`：放行请求全程保持零正则表达式与零 `Promise` 开销。
 */
export function ipFilter(options: IpFilterOptions): HttpMiddleware {
  assertOptionKeys(options);
  const hasAllow = options.allow !== undefined;
  const hasDeny = options.deny !== undefined;
  if (!hasAllow && !hasDeny) {
    throw new HttpDefinitionError('ipFilter requires at least one of "allow" or "deny".');
  }
  const allowMatcher = hasAllow ? compileIpMatcher(options.allow!) : undefined;
  const denyMatcher = hasDeny ? compileIpMatcher(options.deny!) : undefined;
  const denyUnknown = options.denyUnknown === true;
  const getIp = options.getIp;
  if (getIp !== undefined && typeof getIp !== "function") {
    throw new HttpDefinitionError("ipFilter getIp must be a function.");
  }
  const skip = options.skip;
  if (skip !== undefined && typeof skip !== "function") {
    throw new HttpDefinitionError("ipFilter skip must be a function.");
  }
  const message = options.message ?? "Forbidden";
  if (typeof message !== "string" || !message) {
    throw new HttpDefinitionError("ipFilter message must be a non-empty string.");
  }
  const onDeny = options.onDeny;
  if (onDeny !== undefined && typeof onDeny !== "function") {
    throw new HttpDefinitionError("ipFilter onDeny must be a function.");
  }

  const reject = (ip: string | undefined, ctx: HttpContext): Response | Promise<Response> => {
    if (onDeny) return onDeny(ip, ctx);
    throw new ForbiddenError(message);
  };

  return {
    name: "sunx:http-ip-filter",
    sync: true,
    handle(ctx, next) {
      if (skip?.(ctx)) return (next as HttpSyncNext)();
      const ip = getIp ? getIp(ctx) : ctx.ip;

      if (!ip) {
        if (allowMatcher !== undefined || denyUnknown) {
          return reject(undefined, ctx);
        }
        return (next as HttpSyncNext)();
      }

      if (denyMatcher !== undefined && denyMatcher.matches(ip)) {
        return reject(ip, ctx);
      }
      if (allowMatcher !== undefined && !allowMatcher.matches(ip)) {
        return reject(ip, ctx);
      }
      return (next as HttpSyncNext)();
    },
  };
}
