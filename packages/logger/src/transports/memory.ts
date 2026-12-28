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
  /**
   * 最多保留的日志条数（启用固定容量环形缓冲，超出后淘汰最旧记录）；缺省不限制。
   * 在长生命周期开发/调试或压测进程中，强烈建议显式配置（如 `maxEntries: 1000`）以防止内存无限增长。
   */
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
  readonly #ring: Array<CapturedLogRecord | undefined> | undefined;
  #head = 0;
  #count = 0;
  #snapshot: CapturedLogRecord[] | undefined;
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
      this.#ring = new Array<CapturedLogRecord | undefined>(options.maxEntries);
    }
  }

  /** 所有已捕获记录（含原始结构化 `entry` 与格式化后的 `formatted` 文本）。 */
  get records(): readonly CapturedLogRecord[] {
    if (this.#ring === undefined) return this.#records;
    if (this.#snapshot === undefined) {
      const cap = this.#maxEntries!;
      const out = new Array<CapturedLogRecord>(this.#count);
      for (let i = 0; i < this.#count; i++) {
        out[i] = this.#ring[(this.#head + i) % cap]!;
      }
      this.#snapshot = out;
    }
    return this.#snapshot;
  }

  /** 所有已捕获的结构化 `LogEntry`。 */
  get entries(): readonly LogEntry[] {
    return this.records.map((item) => item.entry);
  }

  /** 所有已格式化的输出行文本。 */
  get lines(): readonly string[] {
    return this.records.map((item) => item.formatted);
  }

  /** 当前已捕获条数。 */
  get size(): number {
    return this.#ring === undefined ? this.#records.length : this.#count;
  }

  write(formatted: string, entry: LogEntry): void {
    if (this.#closed) return;
    const record: CapturedLogRecord = { entry, formatted };
    if (this.#ring === undefined) {
      this.#records.push(record);
      return;
    }
    const cap = this.#maxEntries!;
    if (this.#count < cap) {
      this.#ring[(this.#head + this.#count) % cap] = record;
      this.#count++;
    } else {
      this.#ring[this.#head] = record;
      this.#head = (this.#head + 1) % cap;
    }
    this.#snapshot = undefined;
  }

  /** 按稳定 `event` 字段筛选日志。 */
  findByEvent(event: string): readonly CapturedLogRecord[] {
    return this.records.filter((item) => item.entry.event === event);
  }

  /** 按日志级别筛选日志。 */
  findByLevel(level: ActiveLogLevel): readonly CapturedLogRecord[] {
    return this.records.filter((item) => item.entry.level === level);
  }

  /** 清空已捕获日志。 */
  clear(): void {
    this.#records.length = 0;
    if (this.#ring !== undefined) {
      this.#ring.fill(undefined);
      this.#head = 0;
      this.#count = 0;
      this.#snapshot = undefined;
    }
  }

  flush(): void {
    // 内存写入实时同步落入数组，无需额外刷盘。
  }

  close(): void {
    this.#closed = true;
  }
}
