import { describe, expect, it } from "bun:test";
import {
  createTraceContext,
  createTraceparentHeader,
  emailTraceHook,
  formatTraceparent,
  generateSpanId,
  generateTraceId,
  getLogContext,
  isValidSpanId,
  isValidTraceId,
  parseTraceparent,
  runWithLogContext,
  scheduleTraceWrapper,
} from "../index.ts";

describe("W3C Trace Context utilities", () => {
  it("generates valid non-zero traceId and spanId", () => {
    const traceId = generateTraceId();
    const spanId = generateSpanId();
    expect(isValidTraceId(traceId)).toBe(true);
    expect(isValidSpanId(spanId)).toBe(true);
    expect(traceId).not.toBe(generateTraceId());
    expect(spanId).not.toBe(generateSpanId());
  });

  it("validates traceId and spanId boundaries strictly", () => {
    expect(isValidTraceId("00000000000000000000000000000000")).toBe(false);
    expect(isValidTraceId("4bf92f3577b34da6a3ce929d0e0e473")).toBe(false);
    expect(isValidTraceId("4BF92F3577B34DA6A3CE929D0E0E4736")).toBe(false);
    expect(isValidTraceId(123)).toBe(false);

    expect(isValidSpanId("0000000000000000")).toBe(false);
    expect(isValidSpanId("00f067aa0ba902b")).toBe(false);
    expect(isValidSpanId(null)).toBe(false);
  });

  it("parses valid W3C traceparent headers and normalizes case", () => {
    const parsed = parseTraceparent("  00-4BF92F3577B34DA6A3CE929D0E0E4736-00F067AA0BA902B7-01  ");
    expect(parsed).toEqual({
      version: "00",
      traceId: "4bf92f3577b34da6a3ce929d0e0e4736",
      spanId: "00f067aa0ba902b7",
      traceFlags: "01",
    });

    // 未来版本允许附加扩展分段（W3C Trace Context Level 1 §3.2.2）。
    const future = parseTraceparent(
      "01-4bf92f3577b34da6a3ce929d0e0e4736-00f067aa0ba902b7-00-extra",
    );
    expect(future).toEqual({
      version: "01",
      traceId: "4bf92f3577b34da6a3ce929d0e0e4736",
      spanId: "00f067aa0ba902b7",
      traceFlags: "00",
    });
  });

  it("rejects malformed or forbidden traceparent headers", () => {
    expect(parseTraceparent(undefined)).toBeUndefined();
    expect(parseTraceparent(null)).toBeUndefined();
    expect(parseTraceparent("short")).toBeUndefined();
    expect(
      parseTraceparent("ff-4bf92f3577b34da6a3ce929d0e0e4736-00f067aa0ba902b7-01"),
    ).toBeUndefined();
    expect(
      parseTraceparent("00-4bf92f3577b34da6a3ce929d0e0e4736-00f067aa0ba902b7-01-extra"),
    ).toBeUndefined();
    expect(
      parseTraceparent("00-00000000000000000000000000000000-00f067aa0ba902b7-01"),
    ).toBeUndefined();
    expect(
      parseTraceparent("00-4bf92f3577b34da6a3ce929d0e0e4736-0000000000000000-01"),
    ).toBeUndefined();
    expect(
      parseTraceparent("00-4bf92f3577b34da6a3ce929d0e0e4736-00f067aa0ba902b7-zz"),
    ).toBeUndefined();
    expect(
      parseTraceparent("00-4bf92f3577b34da6a3ce929d0e0e4736-00f067aa0ba902b7"),
    ).toBeUndefined();
  });

  it("formats traceparent and creates inherited or fresh trace contexts", () => {
    const header = formatTraceparent({
      traceId: "4BF92F3577B34DA6A3CE929D0E0E4736",
      spanId: "00F067AA0BA902B7",
      version: "ff", // 非法版本自动回落为 00
      traceFlags: "zz", // 非法 flags 自动回落为 01
    });
    expect(header).toBe("00-4bf92f3577b34da6a3ce929d0e0e4736-00f067aa0ba902b7-01");

    const inherited = createTraceContext("00-4bf92f3577b34da6a3ce929d0e0e4736-00f067aa0ba902b7-00");
    expect(inherited.traceId).toBe("4bf92f3577b34da6a3ce929d0e0e4736");
    expect(inherited.parentSpanId).toBe("00f067aa0ba902b7");
    expect(inherited.spanId).not.toBe("00f067aa0ba902b7");
    expect(inherited.traceFlags).toBe("00");

    const fresh = createTraceContext("invalid");
    expect(isValidTraceId(fresh.traceId)).toBe(true);
    expect(isValidSpanId(fresh.spanId)).toBe(true);
    expect(fresh.parentSpanId).toBeUndefined();
    expect(fresh.traceFlags).toBe("01");
  });

  it("builds outbound traceparent from AsyncLocalStorage or explicit context", () => {
    expect(createTraceparentHeader()).toBeUndefined();
    expect(createTraceparentHeader({ traceId: "bad", spanId: "bad" })).toBeUndefined();

    const fromAls = runWithLogContext(
      {
        traceId: "4bf92f3577b34da6a3ce929d0e0e4736",
        spanId: "00f067aa0ba902b7",
        traceFlags: "00",
      },
      () => createTraceparentHeader(),
    );
    expect(fromAls).toBe("00-4bf92f3577b34da6a3ce929d0e0e4736-00f067aa0ba902b7-00");
  });

  it("refills amortized 4096-byte CSPRNG pool across hundreds of IDs with unique valid output", () => {
    const traceIds = new Set<string>();
    const spanIds = new Set<string>();
    // 300 次调用消耗 300 * 24 = 7200 字节，覆盖至少两次 4096 字节随机池重载。
    for (let i = 0; i < 300; i++) {
      const tid = generateTraceId();
      const sid = generateSpanId();
      expect(isValidTraceId(tid)).toBe(true);
      expect(isValidSpanId(sid)).toBe(true);
      traceIds.add(tid);
      spanIds.add(sid);
    }
    expect(traceIds.size).toBe(300);
    expect(spanIds.size).toBe(300);
  });

  it("provides zero-dep scheduleTraceWrapper and emailTraceHook propagators", async () => {
    const wrap = scheduleTraceWrapper({
      extraContext: (ctx) => ({ region: `r-${ctx.attempt}` }),
    });

    let firstTraceId = "";
    const out = await wrap(
      { scheduleId: "cleanup", name: "cleanup", runId: "run-1", attempt: 1 },
      async () => {
        const active = getLogContext()!;
        expect(isValidTraceId(active.traceId)).toBe(true);
        expect(isValidSpanId(active.spanId)).toBe(true);
        expect(active.scheduleId).toBe("cleanup");
        expect(active.scheduleName).toBe("cleanup");
        expect(active.runId).toBe("run-1");
        expect(active.attempt).toBe(1);
        expect(active.region).toBe("r-1");
        firstTraceId = active.traceId as string;
        return 42;
      },
    );
    expect(out).toBe(42);

    // 每次调度执行均生成全新 traceId，且 extraContext 抛错自动隔离。
    const throwingWrap = scheduleTraceWrapper({
      extraContext: () => {
        throw new Error("extra boom");
      },
    });
    await throwingWrap(
      { scheduleId: "cleanup", name: "cleanup", runId: "run-2", attempt: 1 },
      async () => {
        const active = getLogContext()!;
        expect(isValidTraceId(active.traceId)).toBe(true);
        expect(active.traceId).not.toBe(firstTraceId);
      },
    );

    // emailTraceHook 在 ALS 作用域外安全无操作；作用域内注入 traceparent + X-Request-Id 且不覆盖显式头。
    const hook = emailTraceHook();
    const outsideHeaders: Record<string, string> = {};
    hook({ headers: outsideHeaders });
    expect(outsideHeaders).toEqual({});

    runWithLogContext(
      {
        traceId: "4bf92f3577b34da6a3ce929d0e0e4736",
        spanId: "00f067aa0ba902b7",
        requestId: "req-email-1",
      },
      () => {
        const h1: Record<string, string> = {};
        hook({ headers: h1 });
        expect(h1.traceparent).toBe("00-4bf92f3577b34da6a3ce929d0e0e4736-00f067aa0ba902b7-01");
        expect(h1["X-Request-Id"]).toBe("req-email-1");

        // 已有大小写不同头时不覆盖。
        const h2: Record<string, string> = {
          Traceparent: "custom-tp",
          "x-request-id": "explicit-req",
        };
        hook({ headers: h2 });
        expect(h2.Traceparent).toBe("custom-tp");
        expect(h2["x-request-id"]).toBe("explicit-req");
      },
    );

    // 拒绝不安全的含换行/空白 requestId，支持自定义头名。
    const customHook = emailTraceHook({
      traceHeader: "X-Trace",
      requestIdHeader: "X-Correlation-Id",
    });
    runWithLogContext(
      {
        traceId: "4bf92f3577b34da6a3ce929d0e0e4736",
        spanId: "00f067aa0ba902b7",
        requestId: "bad\r\nid",
      },
      () => {
        const headers: Record<string, string> = {};
        customHook({ headers });
        expect(headers["X-Trace"]).toBe("00-4bf92f3577b34da6a3ce929d0e0e4736-00f067aa0ba902b7-01");
        expect(headers["X-Correlation-Id"]).toBeUndefined();
      },
    );
  });
});
