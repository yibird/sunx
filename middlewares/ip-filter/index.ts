// @sunxjs/transform-ignore
import {
  ForbiddenError,
  HttpDefinitionError,
  type HttpContext,
  type HttpMiddleware,
  type HttpSyncNext,
} from "@sunxjs/http";

export interface CompiledIpMatcher {
  /** 判断传入的 IPv4 / IPv6 / `::ffff:a.b.c.d` 字符串是否命中预编译规则集（热路径零正则表达式）。 */
  matches(ip: string): boolean;
  /** 预编译的 32 位无符号 IPv4 `(network, mask)` 连续对数量。 */
  readonly ipv4RuleCount: number;
  /** 预编译的 128 位 `BigInt` IPv6 `(network, mask)` 规则数量。 */
  readonly ipv6RuleCount: number;
}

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

interface Ipv6MaskRule {
  readonly net: bigint;
  readonly mask: bigint;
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

const ALL_128 = (1n << 128n) - 1n;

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

/** 零正则解析 `str[start..end)` 为 32 位无符号 IPv4 整数；语法非法时返回 `-1`。 */
function parseIpv4Range(str: string, start: number, end: number): number {
  if (start >= end) return -1;
  let octets = 0;
  let cur = 0;
  let digits = 0;
  let leadingZero = false;
  let acc = 0;

  for (let i = start; i <= end; i++) {
    const c = i < end ? str.charCodeAt(i) : 46;
    if (c === 46) {
      if (digits === 0 || octets >= 4) return -1;
      acc = ((acc << 8) | cur) >>> 0;
      octets++;
      cur = 0;
      digits = 0;
      leadingZero = false;
      continue;
    }
    if (c < 48 || c > 57) return -1;
    if (leadingZero) return -1;
    const d = c - 48;
    if (digits === 0 && d === 0) leadingZero = true;
    cur = cur * 10 + d;
    if (cur > 255) return -1;
    digits++;
  }
  return octets === 4 ? acc : -1;
}

function hexVal(c: number): number {
  if (c >= 48 && c <= 57) return c - 48;
  if (c >= 97 && c <= 102) return c - 87;
  if (c >= 65 && c <= 70) return c - 55;
  return -1;
}

function parseHexGroups(str: string, start: number, end: number, out: number[]): boolean {
  if (start === end) return true;
  let val = 0;
  let digits = 0;
  for (let i = start; i <= end; i++) {
    const c = i < end ? str.charCodeAt(i) : 58;
    if (c === 58) {
      if (digits === 0 || digits > 4) return false;
      out.push(val);
      val = 0;
      digits = 0;
      continue;
    }
    const h = hexVal(c);
    if (h === -1) return false;
    val = (val << 4) | h;
    digits++;
    if (digits > 4) return false;
  }
  return true;
}

/** 零正则解析 `str[start..end)` 为 128 位 `BigInt` IPv6 地址（含 `::` 压缩、`%zone` 剥离与内嵌 IPv4）。 */
function parseIpv6Range(str: string, start: number, end: number): bigint | null {
  let limit = end;
  for (let i = start; i < end; i++) {
    if (str.charCodeAt(i) === 37) {
      if (i === end - 1) return null;
      limit = i;
      break;
    }
  }
  if (limit - start < 2) return null;

  // Detect embedded trailing IPv4 dotted-quad (e.g. ::ffff:192.168.1.1)
  let firstDot = -1;
  for (let i = start; i < limit; i++) {
    if (str.charCodeAt(i) === 46) {
      firstDot = i;
      break;
    }
  }

  let v4TailHigh = -1;
  let v4TailLow = -1;
  let hexEnd = limit;
  if (firstDot !== -1) {
    let lastColon = -1;
    for (let i = firstDot - 1; i >= start; i--) {
      if (str.charCodeAt(i) === 58) {
        lastColon = i;
        break;
      }
    }
    if (lastColon === -1) return null;
    const v4 = parseIpv4Range(str, lastColon + 1, limit);
    if (v4 < 0) return null;
    v4TailHigh = (v4 >>> 16) & 0xffff;
    v4TailLow = v4 & 0xffff;
    // Preserve `::` if the colon before IPv4 belonged to `::`, otherwise trim the single separator colon
    if (lastColon > start && str.charCodeAt(lastColon - 1) === 58) {
      hexEnd = lastColon + 1;
    } else {
      if (lastColon === start) return null;
      hexEnd = lastColon;
    }
  }

  // Locate at most one `::` in str[start..hexEnd)
  let dblIdx = -1;
  for (let i = start; i < hexEnd - 1; i++) {
    if (str.charCodeAt(i) === 58 && str.charCodeAt(i + 1) === 58) {
      if (dblIdx !== -1) return null;
      if (i + 2 < hexEnd && str.charCodeAt(i + 2) === 58) return null;
      dblIdx = i;
    }
  }

  const maxHexGroups = v4TailHigh !== -1 ? 6 : 8;
  const head: number[] = [];
  const tail: number[] = [];

  if (dblIdx === -1) {
    if (!parseHexGroups(str, start, hexEnd, head)) return null;
    if (head.length !== maxHexGroups) return null;
  } else {
    if (!parseHexGroups(str, start, dblIdx, head)) return null;
    if (!parseHexGroups(str, dblIdx + 2, hexEnd, tail)) return null;
    if (head.length + tail.length >= maxHexGroups) return null;
  }

  let acc = 0n;
  for (let i = 0; i < head.length; i++) {
    acc = (acc << 16n) | BigInt(head[i]!);
  }
  const zeros = maxHexGroups - head.length - tail.length;
  if (dblIdx !== -1 && zeros > 0) {
    acc <<= BigInt(zeros * 16);
  }
  for (let i = 0; i < tail.length; i++) {
    acc = (acc << 16n) | BigInt(tail[i]!);
  }
  if (v4TailHigh !== -1) {
    acc = (acc << 32n) | (BigInt(v4TailHigh) << 16n) | BigInt(v4TailLow);
  }
  return acc;
}

function parsePrefixLen(str: string, start: number, end: number, max: number): number {
  if (start >= end || end - start > 3) return -1;
  if (end - start > 1 && str.charCodeAt(start) === 48) return -1;
  let n = 0;
  for (let i = start; i < end; i++) {
    const c = str.charCodeAt(i);
    if (c < 48 || c > 57) return -1;
    n = n * 10 + (c - 48);
  }
  return n <= max ? n : -1;
}

function unwrapHostBounds(raw: string): readonly [number, number] {
  let s = 0;
  let e = raw.length;
  while (s < e && raw.charCodeAt(s) <= 32) s++;
  while (e > s && raw.charCodeAt(e - 1) <= 32) e--;
  if (s < e && raw.charCodeAt(s) === 91) {
    for (let i = s + 1; i < e; i++) {
      if (raw.charCodeAt(i) === 93) return [s + 1, i];
    }
  }
  return [s, e];
}

function ipv4Mask(prefix: number): number {
  return prefix === 0 ? 0 : (~0 << (32 - prefix)) >>> 0;
}

function ipv6Mask(prefix: number): bigint {
  return prefix === 0 ? 0n : (ALL_128 << BigInt(128 - prefix)) & ALL_128;
}

/**
 * 在启动期将 IPv4 / IPv6 地址与 CIDR 块预编译为紧凑的 32 位无符号掩码表（`Uint32Array`）与 128 位 `BigInt` 掩码表，
 * 自动把 `::ffff:a.b.c.d`（及前缀 `>= 96` 的 IPv4 映射 CIDR）规范化为 32 位无符号匹配，热路径零正则表达式、零对象分配。
 */
export function compileIpMatcher(rules: readonly string[]): CompiledIpMatcher {
  if (!Array.isArray(rules)) {
    throw new HttpDefinitionError("compileIpMatcher rules must be an array of IP or CIDR strings.");
  }

  const v4Pairs: number[] = [];
  const v6Rules: Ipv6MaskRule[] = [];

  for (let r = 0; r < rules.length; r++) {
    const raw = rules[r];
    if (typeof raw !== "string") {
      throw new HttpDefinitionError("IP filter rule must be a string.");
    }
    const trimmed = raw.trim();
    if (!trimmed) {
      throw new HttpDefinitionError("IP filter rule must not be empty.");
    }
    const slash = trimmed.indexOf("/");
    const addrEnd = slash === -1 ? trimmed.length : slash;

    let hasColon = false;
    for (let i = 0; i < addrEnd; i++) {
      if (trimmed.charCodeAt(i) === 58) {
        hasColon = true;
        break;
      }
    }

    if (!hasColon) {
      const v4 = parseIpv4Range(trimmed, 0, addrEnd);
      if (v4 < 0) {
        throw new HttpDefinitionError(`Invalid IPv4 address or CIDR "${raw}".`);
      }
      const prefix = slash === -1 ? 32 : parsePrefixLen(trimmed, slash + 1, trimmed.length, 32);
      if (prefix < 0) {
        throw new HttpDefinitionError(`Invalid IPv4 CIDR prefix length in "${raw}".`);
      }
      const mask = ipv4Mask(prefix);
      v4Pairs.push((v4 & mask) >>> 0, mask);
    } else {
      const v6 = parseIpv6Range(trimmed, 0, addrEnd);
      if (v6 === null) {
        throw new HttpDefinitionError(`Invalid IPv6 address or CIDR "${raw}".`);
      }
      const prefix = slash === -1 ? 128 : parsePrefixLen(trimmed, slash + 1, trimmed.length, 128);
      if (prefix < 0) {
        throw new HttpDefinitionError(`Invalid IPv6 CIDR prefix length in "${raw}".`);
      }
      if (v6 >> 32n === 0xffffn && prefix >= 96) {
        const mappedV4 = Number(v6 & 0xffffffffn) >>> 0;
        const mask = ipv4Mask(prefix - 96);
        v4Pairs.push((mappedV4 & mask) >>> 0, mask);
      } else {
        const mask = ipv6Mask(prefix);
        v6Rules.push({ net: v6 & mask, mask });
      }
    }
  }

  const v4Table = new Uint32Array(v4Pairs);
  const v4Len = v4Table.length;
  const v6Len = v6Rules.length;

  const matchV4 = (ip: number): boolean => {
    for (let i = 0; i < v4Len; i += 2) {
      if ((ip & v4Table[i + 1]!) >>> 0 === v4Table[i]!) return true;
    }
    return false;
  };

  const matchV6 = (ip: bigint): boolean => {
    for (let i = 0; i < v6Len; i++) {
      const rule = v6Rules[i]!;
      if ((ip & rule.mask) === rule.net) return true;
    }
    return false;
  };

  return {
    ipv4RuleCount: v4Len >>> 1,
    ipv6RuleCount: v6Len,
    matches(rawIp: string): boolean {
      if (!rawIp) return false;
      const [s, e] = unwrapHostBounds(rawIp);
      if (s >= e) return false;

      let hasColon = false;
      for (let i = s; i < e; i++) {
        if (rawIp.charCodeAt(i) === 58) {
          hasColon = true;
          break;
        }
      }

      if (!hasColon) {
        if (v4Len === 0) return false;
        const v4 = parseIpv4Range(rawIp, s, e);
        return v4 >= 0 && matchV4(v4);
      }

      const v6 = parseIpv6Range(rawIp, s, e);
      if (v6 === null) return false;
      if (v6 >> 32n === 0xffffn) {
        if (v4Len > 0 && matchV4(Number(v6 & 0xffffffffn) >>> 0)) return true;
      }
      return v6Len > 0 && matchV6(v6);
    },
  };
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
