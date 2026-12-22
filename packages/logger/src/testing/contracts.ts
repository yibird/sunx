import { describe, expect, it } from "bun:test";
import { jsonFormat } from "../formats/json.ts";
import { createStructuredLogger } from "../logger/index.ts";
import { MemoryTransport } from "../transports/memory.ts";
import type { LogTransport, StructuredLogger, StructuredLoggerOptions } from "../types.ts";

/** 测试用 Logger 组合返回值。 */
export interface TestLoggerBundle {
  readonly logger: StructuredLogger;
  readonly memory: MemoryTransport;
}

/**
 * 创建开箱即用的测试 Logger：默认 `level: "debug"`、扁平 `jsonFormat()` 与内存捕获端，
 * 便于在单元与集成测试中断言结构化日志事件、追踪字段与脱敏效果。
 */
export function createTestLogger(
  options: Omit<StructuredLoggerOptions, "transports"> = {},
): TestLoggerBundle {
  const memory = new MemoryTransport();
  const logger = createStructuredLogger({
    level: "debug",
    format: jsonFormat(),
    ...options,
    transports: [memory],
  });
  return { logger, memory };
}

/** 契约测试套件工厂返回句柄。 */
export interface TransportContractFixture {
  readonly transport: LogTransport;
  /** 可选读取底层输出的辅助函数，用于在 `flush()` 后验证日志确实已送达。 */
  readLines?: () => Promise<readonly string[]> | readonly string[];
  /** 可选清理临时目录等测试资源。 */
  cleanup?: () => Promise<void> | void;
}

/**
 * 通用 `LogTransport` 契约测试套件：
 * 验证任意自定义或内置传输器正确支持多级别写入、刷新、幂等关闭及与 `StructuredLogger` 协同工作。
 */
export function verifyLogTransportContract(
  suiteName: string,
  createFixture: () => Promise<TransportContractFixture> | TransportContractFixture,
): void {
  describe(`LogTransport contract: ${suiteName}`, () => {
    it("accepts multi-level structured writes and flushes cleanly", async () => {
      const fixture = await createFixture();
      try {
        const logger = createStructuredLogger({
          level: "debug",
          format: jsonFormat(),
          transports: [fixture.transport],
        });

        logger.debug("debug line", { event: "contract.debug", step: 1 });
        logger.info("info line", { event: "contract.info", step: 2 });
        logger.warn("warn line", { event: "contract.warn", step: 3 });
        logger.error("error line", new Error("boom"), { event: "contract.error", step: 4 });

        await logger.flush();

        if (fixture.readLines) {
          const lines = await fixture.readLines();
          expect(lines.length).toBe(4);
          const parsed = lines.map((line) => JSON.parse(line) as Record<string, unknown>);
          expect(parsed.map((item) => item.event)).toEqual([
            "contract.debug",
            "contract.info",
            "contract.warn",
            "contract.error",
          ]);
          expect((parsed[3]?.error as Record<string, unknown>)?.message).toBe("boom");
        }

        await logger.close();
      } finally {
        await fixture.cleanup?.();
      }
    });

    it("supports idempotent close() without throwing", async () => {
      const fixture = await createFixture();
      try {
        const logger = createStructuredLogger({
          level: "info",
          transports: [fixture.transport],
        });
        logger.info("before close", { event: "contract.beforeClose" });
        await logger.close();
        await logger.close();
        // 关闭后的写入静默忽略且不抛错。
        logger.info("after close", { event: "contract.afterClose" });
        expect(logger.closed).toBe(true);
      } finally {
        await fixture.cleanup?.();
      }
    });
  });
}
