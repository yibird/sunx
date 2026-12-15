import type { LogLevel } from "@sunxjs/core";
import { assertLogLevel, type ActiveLogLevel } from "../levels.ts";
import type { LogEntry, LogFormat, LogTransport } from "../types.ts";

/** 最小可写流契约（兼容 `process.stdout` / `process.stderr` 与自定义流）。 */
export interface ConsoleWritable {
  write(chunk: string): unknown;
}

/** `ConsoleTransport` 配置选项。 */
export interface ConsoleTransportOptions {
  /** 传输器名称，默认 `"console"`。 */
  readonly name?: string;
  /** 可选的单端最低日志级别。 */
  readonly level?: LogLevel;
  /** 可选的单端格式化器（覆盖 Logger 全局默认 `format`）。 */
  readonly format?: LogFormat;
  /** 定向写入 `stderr` 的日志级别集合，默认 `["error"]`。 */
  readonly stderrLevels?: readonly ActiveLogLevel[];
  /** 覆盖 `stdout` 写入目标（默认 `process.stdout`）。 */
  readonly stdout?: ConsoleWritable;
  /** 覆盖 `stderr` 写入目标（默认 `process.stderr`）。 */
  readonly stderr?: ConsoleWritable;
  /** 行尾换行符，默认 `"\n"`。 */
  readonly eol?: string;
  /**
   * 若显式传入 `console` 对象，则改用 `console[level](formatted)` 输出（适合浏览器/自定义 console 替身）；
   * 缺省时优先直写 `stdout`/`stderr`，避免多余引号与控制台二次格式化。
   */
  readonly console?: Pick<Console, "debug" | "info" | "warn" | "error">;
}

/**
 * 标准控制台输出传输器：
 * - 遵循 12-Factor 惯例，默认 `debug`/`info`/`warn` 写入 `stdout`，`error` 写入 `stderr`；
 * - 支持独立 `format`（例如开发环境配置 `prettyFormat()`，同时文件端保持 `jsonFormat()`）。
 */
export class ConsoleTransport implements LogTransport {
  readonly name: string;
  readonly level?: LogLevel;
  readonly format?: LogFormat;

  readonly #stderrLevels: ReadonlySet<ActiveLogLevel>;
  readonly #stdout: ConsoleWritable | undefined;
  readonly #stderr: ConsoleWritable | undefined;
  readonly #console: Pick<Console, "debug" | "info" | "warn" | "error"> | undefined;
  readonly #eol: string;

  constructor(options: ConsoleTransportOptions = {}) {
    this.name = options.name ?? "console";
    this.level =
      options.level === undefined ? undefined : assertLogLevel(options.level, "transport.level");
    this.format = options.format;
    this.#stderrLevels = new Set<ActiveLogLevel>(options.stderrLevels ?? ["error"]);
    this.#eol = options.eol ?? "\n";
    this.#console = options.console;
    this.#stdout = options.stdout ?? (typeof process !== "undefined" ? process.stdout : undefined);
    this.#stderr = options.stderr ?? (typeof process !== "undefined" ? process.stderr : undefined);
  }

  write(formatted: string, entry: LogEntry): void {
    if (this.#console) {
      this.#console[entry.level](formatted);
      return;
    }
    const target = this.#stderrLevels.has(entry.level) ? this.#stderr : this.#stdout;
    if (target) {
      target.write(`${formatted}${this.#eol}`);
      return;
    }
    console[entry.level](formatted);
  }
}
