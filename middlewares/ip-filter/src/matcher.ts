// @sunxjs/transform-ignore
import { HttpDefinitionError } from "@sunxjs/http";
import { parseIpv4Range, parseIpv6Range, parsePrefixLen, unwrapHostBounds } from "./address.ts";

export interface CompiledIpMatcher {
  /** 判断传入的 IPv4 / IPv6 / `::ffff:a.b.c.d` 字符串是否命中预编译规则集（热路径零正则表达式）。 */
  matches(ip: string): boolean;
  /** 预编译的 32 位无符号 IPv4 `(network, mask)` 连续对数量。 */
  readonly ipv4RuleCount: number;
  /** 预编译的 128 位 `BigInt` IPv6 `(network, mask)` 规则数量。 */
  readonly ipv6RuleCount: number;
}

interface Ipv6MaskRule {
  readonly net: bigint;
  readonly mask: bigint;
}

const ALL_128 = (1n << 128n) - 1n;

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
