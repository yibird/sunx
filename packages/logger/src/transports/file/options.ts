import { isPositiveInteger } from "@sunxjs/core/internal";
import type { LogLevel } from "@sunxjs/core";
import { LoggerConfigurationError } from "../../errors.ts";
import type { LogFormat } from "../../types.ts";

/** 支持字节整数或带单位字符串（如 `"10mb"`、`"512kb"`、`"1gb"`）。 */
export type ByteSize = number | `${number}${"b" | "kb" | "mb" | "gb" | "B" | "KB" | "MB" | "GB"}`;

/** 文件日志轮转选项。 */
export interface FileRotateOptions {
  /** 单个活跃日志文件最大字节数（例如 `10 * 1024 * 1024` 或 `"10mb"`）。 */
  readonly maxSize?: ByteSize;
  /** 是否启用按天轮转（跨自然日自动切分归档）。 */
  readonly daily?: boolean;
  /** 按天轮转的时区基准：`"local"`（默认）或 `"utc"`。 */
  readonly timezone?: "local" | "utc";
  /** 最多保留的历史归档文件个数（不含当前活跃文件）；超出时按最旧优先删除。 */
  readonly maxFiles?: number;
}

/** `FileTransport` 配置选项。 */
export interface FileTransportOptions {
  /** 活跃日志文件路径（例如 `"./logs/app.log"`）。 */
  readonly path: string;
  /** 传输器名称，默认 `"file"`。 */
  readonly name?: string;
  /** 可选的单端最低日志级别。 */
  readonly level?: LogLevel;
  /** 可选的单端格式化器（推荐搭配 `jsonFormat()`）。 */
  readonly format?: LogFormat;
  /** 行尾换行符，默认 `"\n"`。 */
  readonly eol?: string;
  /** 内存写缓冲达到该字节阈值时立即触发后台刷盘，默认 64 KiB。 */
  readonly highWaterMark?: number;
  /** 内存队列允许暂存的最大字节数（反压保护），默认 16 MiB；超出时丢弃新日志并回调 `onError`。 */
  readonly maxBufferBytes?: number;
  /** 定时刷盘间隔（毫秒），默认 `1000`；`0` 表示禁用定时刷盘（仍会在微任务合并/显式 `flush` 时刷盘）。 */
  readonly flushIntervalMs?: number;
  /** 日志轮转策略（支持按大小、按天、组合轮转及 `maxFiles` 自动清理）。 */
  readonly rotate?: FileRotateOptions;
  /** 目标目录不存在时自动递归创建，默认 `true`。 */
  readonly mkdir?: boolean;
  /** 可注入时钟函数（毫秒），便于测试按天轮转与归档命名。 */
  readonly now?: () => number;
  /** 异步写入或轮转失败时的错误回调。 */
  readonly onError?: (error: unknown) => void;
}

const BYTE_UNITS: Readonly<Record<string, number>> = {
  b: 1,
  kb: 1024,
  mb: 1024 * 1024,
  gb: 1024 * 1024 * 1024,
};

const BYTE_SIZE_RE = /^(\d+(?:\.\d+)?)\s*(b|kb|mb|gb)$/i;

/** 将字节数或带单位字符串（如 `"50mb"`）解析为正整数字节数。 */
export function parseByteSize(value: ByteSize | string, fieldName = "rotate.maxSize"): number {
  if (typeof value === "number") {
    if (!isPositiveInteger(value)) {
      throw new LoggerConfigurationError(
        `Invalid ${fieldName} "${String(value)}"; expected a positive integer.`,
      );
    }
    return value;
  }
  if (typeof value === "string") {
    const match = BYTE_SIZE_RE.exec(value.trim());
    if (match) {
      const amount = Number(match[1]);
      const unit = BYTE_UNITS[match[2]!.toLowerCase()]!;
      const bytes = Math.floor(amount * unit);
      if (Number.isFinite(bytes) && bytes >= 1) {
        return bytes;
      }
    }
  }
  throw new LoggerConfigurationError(
    `Invalid ${fieldName} "${String(value)}"; expected a positive integer or size string like "10mb".`,
  );
}
