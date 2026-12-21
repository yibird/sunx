import type { LogContext } from "@sunxjs/core";
import { getLogContext } from "./context.ts";
import type { TraceContext } from "./types.ts";

const HEX_TABLE: readonly string[] = Array.from({ length: 256 }, (_, i) =>
  i.toString(16).padStart(2, "0"),
);

const HEX_NIBBLE = new Int8Array(128).fill(-1);
for (let i = 0; i < 10; i++) HEX_NIBBLE[48 + i] = i;
for (let i = 0; i < 6; i++) {
  HEX_NIBBLE[97 + i] = 10 + i;
  HEX_NIBBLE[65 + i] = 10 + i;
}

const LOWER_HEX_NIBBLE = new Int8Array(128).fill(-1);
for (let i = 0; i < 10; i++) LOWER_HEX_NIBBLE[48 + i] = i;
for (let i = 0; i < 6; i++) LOWER_HEX_NIBBLE[97 + i] = 10 + i;

/** 均摊 CSPRNG 随机池大小（4 KiB，每次填充约可服务 170 次 HTTP 请求的 traceId + spanId 生成）。 */
const RANDOM_POOL_SIZE = 4096;
const randomPool = new Uint8Array(RANDOM_POOL_SIZE);
let randomPoolOffset = RANDOM_POOL_SIZE;

/** 生成符合 W3C Trace Context 规范的 32 位十六进制 `traceId`（16 字节非全零）。 */
export function generateTraceId(): string {
  for (;;) {
    if (randomPoolOffset + 16 > RANDOM_POOL_SIZE) {
      crypto.getRandomValues(randomPool);
      randomPoolOffset = 0;
    }
    const o = randomPoolOffset;
    randomPoolOffset = o + 16;
    const b0 = randomPool[o]!,
      b1 = randomPool[o + 1]!,
      b2 = randomPool[o + 2]!,
      b3 = randomPool[o + 3]!,
      b4 = randomPool[o + 4]!,
      b5 = randomPool[o + 5]!,
      b6 = randomPool[o + 6]!,
      b7 = randomPool[o + 7]!,
      b8 = randomPool[o + 8]!,
      b9 = randomPool[o + 9]!,
      b10 = randomPool[o + 10]!,
      b11 = randomPool[o + 11]!,
      b12 = randomPool[o + 12]!,
      b13 = randomPool[o + 13]!,
      b14 = randomPool[o + 14]!,
      b15 = randomPool[o + 15]!;
    if (
      (b0 | b1 | b2 | b3 | b4 | b5 | b6 | b7 | b8 | b9 | b10 | b11 | b12 | b13 | b14 | b15) !==
      0
    ) {
      return `${HEX_TABLE[b0]}${HEX_TABLE[b1]}${HEX_TABLE[b2]}${HEX_TABLE[b3]}${HEX_TABLE[b4]}${HEX_TABLE[b5]}${HEX_TABLE[b6]}${HEX_TABLE[b7]}${HEX_TABLE[b8]}${HEX_TABLE[b9]}${HEX_TABLE[b10]}${HEX_TABLE[b11]}${HEX_TABLE[b12]}${HEX_TABLE[b13]}${HEX_TABLE[b14]}${HEX_TABLE[b15]}`;
    }
  }
}

/** 生成符合 W3C Trace Context 规范的 16 位十六进制 `spanId`（8 字节非全零）。 */
export function generateSpanId(): string {
  for (;;) {
    if (randomPoolOffset + 8 > RANDOM_POOL_SIZE) {
      crypto.getRandomValues(randomPool);
      randomPoolOffset = 0;
    }
    const o = randomPoolOffset;
    randomPoolOffset = o + 8;
    const b0 = randomPool[o]!,
      b1 = randomPool[o + 1]!,
      b2 = randomPool[o + 2]!,
      b3 = randomPool[o + 3]!,
      b4 = randomPool[o + 4]!,
      b5 = randomPool[o + 5]!,
      b6 = randomPool[o + 6]!,
      b7 = randomPool[o + 7]!;
    if ((b0 | b1 | b2 | b3 | b4 | b5 | b6 | b7) !== 0) {
      return `${HEX_TABLE[b0]}${HEX_TABLE[b1]}${HEX_TABLE[b2]}${HEX_TABLE[b3]}${HEX_TABLE[b4]}${HEX_TABLE[b5]}${HEX_TABLE[b6]}${HEX_TABLE[b7]}`;
    }
  }
}

function isLowerHexNonZero(str: string, expectedLen: number): boolean {
  if (str.length !== expectedLen) return false;
  let nonZero = 0;
  for (let i = 0; i < expectedLen; i++) {
    const c = str.charCodeAt(i);
    if (c >= 128) return false;
    const nib = LOWER_HEX_NIBBLE[c]!;
    if (nib < 0) return false;
    nonZero |= nib;
  }
  return nonZero !== 0;
}

function parseHexByte(str: string, offset: number): number {
  const c0 = str.charCodeAt(offset);
  const c1 = str.charCodeAt(offset + 1);
  if (c0 >= 128 || c1 >= 128) return -1;
  const hi = HEX_NIBBLE[c0]!;
  const lo = HEX_NIBBLE[c1]!;
  return hi < 0 || lo < 0 ? -1 : (hi << 4) | lo;
}

/** 校验字符串是否为合法 W3C `traceId`（32 位小写十六进制且非全零）。 */
export function isValidTraceId(value: unknown): value is string {
  return typeof value === "string" && isLowerHexNonZero(value, 32);
}

/** 校验字符串是否为合法 W3C `spanId`（16 位小写十六进制且非全零）。 */
export function isValidSpanId(value: unknown): value is string {
  return typeof value === "string" && isLowerHexNonZero(value, 16);
}

/**
 * 严格按 W3C Trace Context Level 1 规范解析 `traceparent` 头：
 * `version-traceId-parentId-traceFlags`（例如 `00-4bf92f3577b34da6a3ce929d0e0e4736-00f067aa0ba902b7-01`）。
 *
 * - 拒绝无效版本 `ff`、全零 `traceId` 与全零 `spanId`；
 * - 版本 `00` 严格要求 4 段；更高版本允许向后兼容的附加分段；
 * - 十六进制规范化为小写；解析失败返回 `undefined`。
 */
export function parseTraceparent(header: string | null | undefined): TraceContext | undefined {
  if (typeof header !== "string") return undefined;
  const rawLen = header.length;
  if (rawLen < 55) return undefined;
  let s = 0;
  let e = rawLen;
  if (header.charCodeAt(0) <= 32 || header.charCodeAt(0) >= 127) {
    while (s < e) {
      const c = header.charCodeAt(s);
      if (c > 32 && c < 127) break;
      if (c > 32 && header[s]!.trim() !== "") break;
      s++;
    }
  }
  if (e > s && (header.charCodeAt(e - 1) <= 32 || header.charCodeAt(e - 1) >= 127)) {
    while (e > s) {
      const c = header.charCodeAt(e - 1);
      if (c > 32 && c < 127) break;
      if (c > 32 && header[e - 1]!.trim() !== "") break;
      e--;
    }
  }
  const len = e - s;
  if (len < 55) return undefined;
  if (
    header.charCodeAt(s + 2) !== 45 ||
    header.charCodeAt(s + 35) !== 45 ||
    header.charCodeAt(s + 52) !== 45
  ) {
    return undefined;
  }

  const versionByte = parseHexByte(header, s);
  if (versionByte < 0 || versionByte === 0xff) return undefined;
  if (versionByte === 0) {
    if (len !== 55) return undefined;
  } else if (len !== 55 && header.charCodeAt(s + 55) !== 45) {
    return undefined;
  }

  const flagsByte = parseHexByte(header, s + 53);
  if (flagsByte < 0) return undefined;

  let traceNonZero = 0;
  let traceHasUpper = false;
  for (let i = s + 3; i < s + 35; i++) {
    const c = header.charCodeAt(i);
    if (c >= 128) return undefined;
    const nib = HEX_NIBBLE[c]!;
    if (nib < 0) return undefined;
    traceNonZero |= nib;
    if (c >= 65 && c <= 70) traceHasUpper = true;
  }
  if (traceNonZero === 0) return undefined;

  let spanNonZero = 0;
  let spanHasUpper = false;
  for (let i = s + 36; i < s + 52; i++) {
    const c = header.charCodeAt(i);
    if (c >= 128) return undefined;
    const nib = HEX_NIBBLE[c]!;
    if (nib < 0) return undefined;
    spanNonZero |= nib;
    if (c >= 65 && c <= 70) spanHasUpper = true;
  }
  if (spanNonZero === 0) return undefined;

  const rawTrace = header.slice(s + 3, s + 35);
  const rawSpan = header.slice(s + 36, s + 52);

  return {
    version: HEX_TABLE[versionByte]!,
    traceId: traceHasUpper ? rawTrace.toLowerCase() : rawTrace,
    spanId: spanHasUpper ? rawSpan.toLowerCase() : rawSpan,
    traceFlags: HEX_TABLE[flagsByte]!,
  };
}

/** 将 `TraceContext` 格式化为标准 W3C `traceparent` 头字符串。 */
export function formatTraceparent(
  trace: Pick<TraceContext, "traceId" | "spanId"> & {
    readonly version?: string;
    readonly traceFlags?: string;
  },
): string {
  let version = "00";
  if (trace.version !== undefined) {
    if (trace.version === "00") {
      version = "00";
    } else if (trace.version.length === 2) {
      const vb = parseHexByte(trace.version, 0);
      if (vb >= 0 && vb !== 0xff) version = HEX_TABLE[vb]!;
    }
  }
  let flags = "01";
  if (trace.traceFlags !== undefined) {
    if (trace.traceFlags === "01" || trace.traceFlags === "00") {
      flags = trace.traceFlags;
    } else if (trace.traceFlags.length === 2) {
      const fb = parseHexByte(trace.traceFlags, 0);
      if (fb >= 0) flags = HEX_TABLE[fb]!;
    }
  }
  return `${version}-${trace.traceId.toLowerCase()}-${trace.spanId.toLowerCase()}-${flags}`;
}

/**
 * @internal 基于已解析的入站 `TraceContext` 创建当前节点追踪上下文，避免调用方重复解析 `traceparent`。
 */
export function createTraceContextFromParsed(parsed: TraceContext | undefined): TraceContext {
  if (parsed) {
    return {
      version: "00",
      traceId: parsed.traceId,
      spanId: generateSpanId(),
      parentSpanId: parsed.spanId,
      traceFlags: parsed.traceFlags,
    };
  }
  return {
    version: "00",
    traceId: generateTraceId(),
    spanId: generateSpanId(),
    traceFlags: "01",
  };
}

/**
 * 基于入站 `traceparent` 头创建当前节点的追踪上下文：
 * - 若入站头有效：继承 `traceId` 与 `traceFlags`，将入站 `spanId` 记录为 `parentSpanId` 并生成新的本地 `spanId`；
 * - 若缺失或非法：开启全新的根链路（`version: "00"`, `traceFlags: "01"`）。
 */
export function createTraceContext(incomingHeader?: string | null): TraceContext {
  return createTraceContextFromParsed(parseTraceparent(incomingHeader));
}

/**
 * 从当前活跃日志上下文（或显式传入的上下文）构造 W3C `traceparent` 请求头，
 * 便于向外部 `fetch()` 或 `@sunxjs/queue` 任务透传分布式链路上下文。
 * 若上下文不含合法的 `traceId` 与 `spanId`，返回 `undefined`。
 */
export function createTraceparentHeader(context?: LogContext): string | undefined {
  const source = context ?? getLogContext();
  if (!source) return undefined;
  const traceId = typeof source.traceId === "string" ? source.traceId.toLowerCase() : undefined;
  const spanId = typeof source.spanId === "string" ? source.spanId.toLowerCase() : undefined;
  if (!isValidTraceId(traceId) || !isValidSpanId(spanId)) return undefined;
  const flags = typeof source.traceFlags === "string" ? source.traceFlags : "01";
  return formatTraceparent({ traceId, spanId, traceFlags: flags });
}
