import type { LogLevel } from "@sunxjs/core";
import { LoggerConfigurationError } from "../errors.ts";
import { assertLogLevel, type ActiveLogLevel } from "../levels.ts";
import type { LogEntry, LogFormat, LogTransport } from "../types.ts";

/** 内存传输器保存的单条已捕获日志。 */
export interface CapturedLogRecord {
  readonly entry: LogEntry;
  readonly formatted: string;
}

/** `MemoryTransport` 配置选项。 */
export interface MemoryTransportOptions {
  /** 传输器名称，默认 `"memory"`。 */
  readonly name?: string;
  /** 可选的单端最低日志级别。 */
  readonly level?: LogLevel;
  /** 可选的单端格式化器。 */
  readonly format?: LogFormat;
  /** 最多保留的日志条数（超出后淘汰最旧记录）；缺省不限制。 */
  readonly maxEntries?: number;
}

/**
 * 内存日志传输器：零 I/O 捕获结构化 `LogEntry` 与格式化行，
 * 既适用于单测/集成测试断言，也适合调试期内存环形缓冲查看最近日志。
 */
export class MemoryTransport implements LogTransport {
  readonly name: string;
  readonly level?: LogLevel;
  readonly format?: LogFormat;

  readonly #maxEntries: number | undefined;
  readonly #records: CapturedLogRecord[] = [];
  #closed = false;

  constructor(options: MemoryTransportOptions = {}) {
    this.name = options.name ?? "memory";
    this.level =
      options.level === undefined ? undefined : assertLogLevel(options.level, "transport.level");
    this.format = options.format;
    if (options.maxEntries !== undefined) {
      if (!Number.isInteger(options.maxEntries) || options.maxEntries < 1) {
        throw new LoggerConfigurationError(
          `Invalid maxEntries "${String(options.maxEntries)}"; expected a positive integer.`,
        );
      }
      this.#maxEntries = options.maxEntries;
    }
  }

  /** 所有已捕获记录（含原始结构化 `entry` 与格式化后的 `formatted` 文本）。 */
  get records(): readonly CapturedLogRecord[] {
    return this.#records;
  }

  /** 所有已捕获的结构化 `LogEntry`。 */
  get entries(): readonly LogEntry[] {
    return this.#records.map((item) => item.entry);
  }

  /** 所有已格式化的输出行文本。 */
  get lines(): readonly string[] {
    return this.#records.map((item) => item.formatted);
  }

  /** 当前已捕获条数。 */
  get size(): number {
    return this.#records.length;
  }

  write(formatted: string, entry: LogEntry): void {
    if (this.#closed) return;
    if (this.#maxEntries !== undefined && this.#records.length >= this.#maxEntries) {
      this.#records.shift();
    }
    this.#records.push({ entry, formatted });
  }

  /** 按稳定 `event` 字段筛选日志。 */
  findByEvent(event: string): readonly CapturedLogRecord[] {
    return this.#records.filter((item) => item.entry.event === event);
  }

  /** 按日志级别筛选日志。 */
  findByLevel(level: ActiveLogLevel): readonly CapturedLogRecord[] {
    return this.#records.filter((item) => item.entry.level === level);
  }

  /** 清空已捕获日志。 */
  clear(): void {
    this.#records.length = 0;
  }

  flush(): void {
    // 内存写入实时同步落入数组，无需额外刷盘。
  }

  close(): void {
    this.#closed = true;
  }
}
