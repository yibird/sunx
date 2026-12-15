import type { LogContext } from "@sunxjs/core";
import { getLogContext } from "./context.ts";
import type { TraceContext } from "./types.ts";

const TRACE_VERSION_RE = /^[0-9a-f]{2}$/;
const TRACE_ID_RE = /^[0-9a-f]{32}$/;
const SPAN_ID_RE = /^[0-9a-f]{16}$/;
const TRACE_FLAGS_RE = /^[0-9a-f]{2}$/;
const ALL_ZERO_TRACE_ID = "00000000000000000000000000000000";
const ALL_ZERO_SPAN_ID = "0000000000000000";

const HEX_TABLE: readonly string[] = Array.from({ length: 256 }, (_, i) =>
  i.toString(16).padStart(2, "0"),
);

/** 均摊 CSPRNG 随机池大小（4 KiB，每次填充约可服务 170 次 HTTP 请求的 traceId + spanId 生成）。 */
const RANDOM_POOL_SIZE = 4096;
const randomPool = new Uint8Array(RANDOM_POOL_SIZE);
let randomPoolOffset = RANDOM_POOL_SIZE;

/** 从均摊密码学随机池读取指定字节数的非全零小写十六进制字符串，避免每请求重复分配与系统调用。 */
function randomNonZeroHex(byteLength: number): string {
  for (;;) {
    if (randomPoolOffset + byteLength > RANDOM_POOL_SIZE) {
      crypto.getRandomValues(randomPool);
      randomPoolOffset = 0;
    }
    const start = randomPoolOffset;
    const end = start + byteLength;
    randomPoolOffset = end;

    let nonZero = 0;
    let out = "";
    for (let i = start; i < end; i++) {
      const value = randomPool[i]!;
      nonZero |= value;
      out += HEX_TABLE[value]!;
    }
    if (nonZero !== 0) return out;
  }
}

/** 生成符合 W3C Trace Context 规范的 32 位十六进制 `traceId`（16 字节非全零）。 */
export function generateTraceId(): string {
  return randomNonZeroHex(16);
}

/** 生成符合 W3C Trace Context 规范的 16 位十六进制 `spanId`（8 字节非全零）。 */
export function generateSpanId(): string {
  return randomNonZeroHex(8);
}

/** 校验字符串是否为合法 W3C `traceId`（32 位小写十六进制且非全零）。 */
export function isValidTraceId(value: unknown): value is string {
  return typeof value === "string" && TRACE_ID_RE.test(value) && value !== ALL_ZERO_TRACE_ID;
}

/** 校验字符串是否为合法 W3C `spanId`（16 位小写十六进制且非全零）。 */
export function isValidSpanId(value: unknown): value is string {
  return typeof value === "string" && SPAN_ID_RE.test(value) && value !== ALL_ZERO_SPAN_ID;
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
  const trimmed = header.trim().toLowerCase();
  if (trimmed.length < 55) return undefined;

  const parts = trimmed.split("-");
  if (parts.length < 4) return undefined;

  const version = parts[0]!;
  const traceId = parts[1]!;
  const spanId = parts[2]!;
  const traceFlags = parts[3]!;

  if (!TRACE_VERSION_RE.test(version) || version === "ff") return undefined;
  if (version === "00" && parts.length !== 4) return undefined;
  if (!TRACE_ID_RE.test(traceId) || traceId === ALL_ZERO_TRACE_ID) return undefined;
  if (!SPAN_ID_RE.test(spanId) || spanId === ALL_ZERO_SPAN_ID) return undefined;
  if (!TRACE_FLAGS_RE.test(traceFlags)) return undefined;

  return {
    version,
    traceId,
    spanId,
    traceFlags,
  };
}

/** 将 `TraceContext` 格式化为标准 W3C `traceparent` 头字符串。 */
export function formatTraceparent(
  trace: Pick<TraceContext, "traceId" | "spanId"> & {
    readonly version?: string;
    readonly traceFlags?: string;
  },
): string {
  const version =
    trace.version && TRACE_VERSION_RE.test(trace.version) && trace.version !== "ff"
      ? trace.version.toLowerCase()
      : "00";
  const flags =
    trace.traceFlags && TRACE_FLAGS_RE.test(trace.traceFlags)
      ? trace.traceFlags.toLowerCase()
      : "01";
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
