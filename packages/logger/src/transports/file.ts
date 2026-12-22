import { close as closeFs, open as openFs, write as writeFs } from "node:fs";
import { mkdir, open, readdir, rename, stat, unlink, type FileHandle } from "node:fs/promises";
import { basename, dirname, extname, join, resolve } from "node:path";
import type { LogLevel } from "@sunxjs/core";
import { isPositiveInteger } from "@sunxjs/core/internal";
import { LoggerConfigurationError, LoggerTransportError } from "../errors.ts";
import {
  INTERNAL_DIRECT_WRITE,
  INTERNAL_DIRECT_WRITE_RAW,
  INTERNAL_SYNC_RAW_WRITER,
  INTERNAL_TRANSPORT_EOL,
} from "../internal.ts";
import { assertLogLevel, type ActiveLogLevel } from "../levels.ts";
import type { LogEntry, LogFormat, LogTransport } from "../types.ts";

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

interface PendingChunk {
  readonly data: Uint8Array;
  readonly bytes: number;
  readonly timestampMs: number;
}

function concatChunks(chunks: readonly Uint8Array[], totalBytes: number): Uint8Array {
  if (chunks.length === 1) return chunks[0]!;
  const merged = new Uint8Array(totalBytes);
  let offset = 0;
  for (let i = 0; i < chunks.length; i++) {
    const chunk = chunks[i]!;
    merged.set(chunk, offset);
    offset += chunk.byteLength;
  }
  return merged;
}

function openAppendFd(filePath: string): Promise<number> {
  return new Promise<number>((res, rej) => {
    openFs(filePath, "a", (err, fd) => {
      if (err) rej(err);
      else res(fd);
    });
  });
}

function closeFd(fd: number): Promise<void> {
  return new Promise<void>((res, rej) => {
    closeFs(fd, (err) => {
      if (err) rej(err);
      else res();
    });
  });
}

function writeFdString(fd: number, str: string): Promise<number> {
  return new Promise<number>((res, rej) => {
    writeFs(fd, str, null, "utf8", (err, written) => {
      if (err) rej(err);
      else if (written <= 0) rej(new Error("Short write returned 0 bytes written."));
      else res(written);
    });
  });
}

function writeFdBuffer(fd: number, data: Uint8Array): Promise<void> {
  return new Promise<void>((res, rej) => {
    let offset = 0;
    const step = (): void => {
      writeFs(fd, data, offset, data.byteLength - offset, null, (err, written) => {
        if (err) {
          rej(err);
          return;
        }
        if (written <= 0) {
          rej(new Error("Short write returned 0 bytes written."));
          return;
        }
        offset += written;
        if (offset < data.byteLength) step();
        else res();
      });
    };
    step();
  });
}

async function writeAll(handle: FileHandle, data: Uint8Array): Promise<void> {
  let offset = 0;
  while (offset < data.byteLength) {
    const { bytesWritten } = await handle.write(data, offset, data.byteLength - offset);
    if (bytesWritten <= 0) {
      throw new Error("Short write returned 0 bytes written.");
    }
    offset += bytesWritten;
  }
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

function escapeRegExp(text: string): string {
  return text.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
}

function pad2(value: number): string {
  return value < 10 ? `0${value}` : String(value);
}

function pad3(value: number): string {
  if (value < 10) return `00${value}`;
  if (value < 100) return `0${value}`;
  return String(value);
}

interface DayWindow {
  readonly dateKey: string;
  readonly startMs: number;
  readonly nextBoundaryMs: number;
}

/** 格式化日期键 `YYYY-MM-DD`。 */
function formatDateKey(timestampMs: number, timezone: "local" | "utc"): string {
  const date = new Date(timestampMs);
  if (timezone === "utc") {
    return `${date.getUTCFullYear()}-${pad2(date.getUTCMonth() + 1)}-${pad2(date.getUTCDate())}`;
  }
  return `${date.getFullYear()}-${pad2(date.getMonth() + 1)}-${pad2(date.getDate())}`;
}

/** 计算指定时间戳所在自然日的起止边界（`startMs <= ts < nextBoundaryMs`）与日期键，避免热路径逐条格式化日期。 */
function computeDayWindow(timestampMs: number, timezone: "local" | "utc"): DayWindow {
  const date = new Date(timestampMs);
  if (timezone === "utc") {
    const year = date.getUTCFullYear();
    const month = date.getUTCMonth();
    const day = date.getUTCDate();
    return {
      dateKey: `${year}-${pad2(month + 1)}-${pad2(day)}`,
      startMs: Date.UTC(year, month, day),
      nextBoundaryMs: Date.UTC(year, month, day + 1),
    };
  }
  const year = date.getFullYear();
  const month = date.getMonth();
  const day = date.getDate();
  return {
    dateKey: `${year}-${pad2(month + 1)}-${pad2(day)}`,
    startMs: new Date(year, month, day, 0, 0, 0, 0).getTime(),
    nextBoundaryMs: new Date(year, month, day + 1, 0, 0, 0, 0).getTime(),
  };
}

/** 格式化包含毫秒的时间戳标记 `YYYY-MM-DDTHH-MM-SS-mmm`（文件名安全，无冒号）。 */
function formatTimestampToken(timestampMs: number, timezone: "local" | "utc"): string {
  const date = new Date(timestampMs);
  if (timezone === "utc") {
    return `${formatDateKey(timestampMs, "utc")}T${pad2(date.getUTCHours())}-${pad2(date.getUTCMinutes())}-${pad2(date.getUTCSeconds())}-${pad3(date.getUTCMilliseconds())}`;
  }
  return `${formatDateKey(timestampMs, "local")}T${pad2(date.getHours())}-${pad2(date.getMinutes())}-${pad2(date.getSeconds())}-${pad3(date.getMilliseconds())}`;
}

/** 检查文件是否存在。 */
async function fileExists(targetPath: string): Promise<boolean> {
  try {
    await stat(targetPath);
    return true;
  } catch {
    return false;
  }
}

/**
 * 生产级文件日志传输器：
 * - 无轮转模式采用 Rope 字符串批处理 + 单次 UTF-8 编码与单次系统调用落盘（零每行原生边界开销），
 *   并在打开时直接 `open("a")` 仅于 `ENOENT` 时回退 `mkdir`；
 * - 轮转模式保持逐条精确字节边界与时间戳；
 * - 轮转前先释放当前文件句柄再执行原子 `rename`，完全兼容 Windows 与 Linux/macOS；
 * - 支持按大小（`maxSize`）、按天（`daily`）、组合轮转及 `maxFiles` 自动清理历史归档。
 */
export class FileTransport implements LogTransport {
  readonly name: string;
  readonly level?: LogLevel;
  readonly format?: LogFormat;
  readonly [INTERNAL_TRANSPORT_EOL]: string;
  readonly [INTERNAL_SYNC_RAW_WRITER]?: (lineWithEol: string, level: ActiveLogLevel) => void;

  readonly #filePath: string;
  readonly #dirPath: string;
  readonly #baseName: string;
  readonly #extName: string;
  readonly #archivePattern: RegExp;
  readonly #archiveSequencePattern: RegExp;
  readonly #eol: string;
  readonly #eolBuf: Buffer;
  readonly #eolLen: number;
  readonly #highWaterMark: number;
  readonly #maxBufferBytes: number;
  readonly #flushIntervalMs: number;
  readonly #maxSize: number | undefined;
  readonly #daily: boolean;
  readonly #useRope: boolean;
  readonly #timezone: "local" | "utc";
  readonly #maxFiles: number | undefined;
  readonly #mkdir: boolean;
  readonly #now: () => number;
  readonly #onError: ((error: unknown) => void) | undefined;

  #handle: FileHandle | undefined;
  #fd: number | undefined;
  #dirEnsured = false;
  #initialized = false;
  #currentFileBytes = 0;
  #currentDateKey: string | undefined;
  #currentDayStartMs = 0;
  #nextDayBoundaryMs = 0;
  #rotationSequence = 0;
  #sequenceInitialized = false;

  // 轮转模式逐条队列
  #queue: PendingChunk[] = [];

  // 无轮转模式 Rope 批处理缓冲
  #bufStr = "";
  #failedBufs: Uint8Array[] = [];

  #queuedBytes = 0;
  #inFlightBytes = 0;
  #drainScheduled = false;
  #drainPromise: Promise<void> | undefined;
  #flushTimer: ReturnType<typeof setInterval> | undefined;
  #closing = false;
  #closed = false;
  #droppedCount = 0;

  constructor(options: FileTransportOptions) {
    if (!options || typeof options.path !== "string" || options.path.trim().length === 0) {
      throw new LoggerConfigurationError("FileTransport requires a non-empty file path.");
    }

    this.name = options.name ?? "file";
    this.level =
      options.level === undefined ? undefined : assertLogLevel(options.level, "transport.level");
    this.format = options.format;

    this.#filePath = resolve(options.path);
    this.#dirPath = dirname(this.#filePath);
    this.#extName = extname(this.#filePath);
    this.#baseName = basename(this.#filePath, this.#extName);
    const escapedBase = escapeRegExp(this.#baseName);
    const escapedExt = escapeRegExp(this.#extName);
    this.#archivePattern = new RegExp(
      `^${escapedBase}\\.\\d{4}-\\d{2}-\\d{2}(?:T\\d{2}-\\d{2}-\\d{2}-\\d{3})?(?:\\.\\d+)?${escapedExt}$`,
    );
    this.#archiveSequencePattern = new RegExp(
      `^${escapedBase}\\.\\d{4}-\\d{2}-\\d{2}(?:T\\d{2}-\\d{2}-\\d{2}-\\d{3})?\\.(\\d+)${escapedExt}$`,
    );

    this.#eol = options.eol ?? "\n";
    this[INTERNAL_TRANSPORT_EOL] = this.#eol;
    this.#eolBuf = Buffer.from(this.#eol, "utf8");
    this.#eolLen = this.#eolBuf.byteLength;
    this.#highWaterMark = options.highWaterMark ?? 64 * 1024;
    if (!Number.isInteger(this.#highWaterMark) || this.#highWaterMark < 1) {
      throw new LoggerConfigurationError("FileTransport highWaterMark must be a positive integer.");
    }
    this.#maxBufferBytes = options.maxBufferBytes ?? 16 * 1024 * 1024;
    if (!Number.isInteger(this.#maxBufferBytes) || this.#maxBufferBytes < this.#highWaterMark) {
      throw new LoggerConfigurationError(
        "FileTransport maxBufferBytes must be an integer >= highWaterMark.",
      );
    }

    this.#flushIntervalMs = options.flushIntervalMs ?? 1000;
    if (!Number.isInteger(this.#flushIntervalMs) || this.#flushIntervalMs < 0) {
      throw new LoggerConfigurationError(
        "FileTransport flushIntervalMs must be a non-negative integer.",
      );
    }

    const rotate = options.rotate;
    this.#maxSize = rotate?.maxSize === undefined ? undefined : parseByteSize(rotate.maxSize);
    this.#daily = rotate?.daily ?? false;
    this.#useRope = this.#maxSize === undefined && !this.#daily;

    this.#timezone = rotate?.timezone ?? "local";
    if (this.#timezone !== "local" && this.#timezone !== "utc") {
      throw new LoggerConfigurationError(
        `Invalid rotate.timezone "${String(this.#timezone)}"; expected "local" or "utc".`,
      );
    }
    if (rotate?.maxFiles !== undefined) {
      if (!Number.isInteger(rotate.maxFiles) || rotate.maxFiles < 1) {
        throw new LoggerConfigurationError(
          `Invalid rotate.maxFiles "${String(rotate.maxFiles)}"; expected a positive integer.`,
        );
      }
      this.#maxFiles = rotate.maxFiles;
    }

    this.#mkdir = options.mkdir ?? true;
    this.#now = options.now ?? Date.now;
    this.#onError = options.onError;

    if (this.#flushIntervalMs > 0) {
      this.#flushTimer = setInterval(() => {
        if (this.#hasPending() && !this.#closing && !this.#closed) {
          this.#triggerDrain();
        }
      }, this.#flushIntervalMs);
      // 定时器不阻塞进程正常退出。
      this.#flushTimer.unref?.();
    }

    if (this.#useRope && this.#highWaterMark >= 1024) {
      const maxBytes = this.#maxBufferBytes;
      const hwm = this.#highWaterMark;
      this[INTERNAL_SYNC_RAW_WRITER] = (lineWithEol: string): void => {
        if (this.#closing || this.#closed) return;
        if (this.#queuedBytes + this.#inFlightBytes + lineWithEol.length * 3 <= maxBytes) {
          this.#bufStr += lineWithEol;
          this.#queuedBytes += lineWithEol.length;
          if (this.#queuedBytes >= hwm) {
            if (this.#drainPromise === undefined) this.#triggerDrain();
          } else if (!this.#drainScheduled && this.#drainPromise === undefined) {
            this.#scheduleMicrotaskDrain();
          }
          return;
        }
        this.#writeDirect(lineWithEol, true);
      };
    }
  }

  /** 解析后的活跃日志绝对路径。 */
  get filePath(): string {
    return this.#filePath;
  }

  /** 因触发 `maxBufferBytes` 反压上限而丢弃的日志条数。 */
  get droppedCount(): number {
    return this.#droppedCount;
  }

  #hasPending(): boolean {
    return this.#useRope
      ? this.#bufStr.length > 0 || this.#failedBufs.length > 0
      : this.#queue.length > 0;
  }

  #failedBytes(): number {
    let total = 0;
    for (let i = 0; i < this.#failedBufs.length; i++) {
      total += this.#failedBufs[i]!.byteLength;
    }
    return total;
  }

  write(formatted: string, _entry: LogEntry): void {
    this.#writeDirect(formatted, false);
  }

  [INTERNAL_DIRECT_WRITE](formatted: string, _level: ActiveLogLevel): void {
    this.#writeDirect(formatted, false);
  }

  [INTERNAL_DIRECT_WRITE_RAW](lineWithEol: string, _level: ActiveLogLevel): void {
    this.#writeDirect(lineWithEol, true);
  }

  #scheduleMicrotaskDrain(): void {
    // 合并同一事件循环 tick 内的多次写入，降低系统调用次数同时保持低延迟落盘。
    this.#drainScheduled = true;
    queueMicrotask(() => {
      this.#drainScheduled = false;
      if (
        this.#hasPending() &&
        !this.#closing &&
        !this.#closed &&
        this.#drainPromise === undefined
      ) {
        this.#triggerDrain();
      }
    });
  }

  #scheduleOrDrain(): void {
    if (this.#queuedBytes >= this.#highWaterMark) {
      if (this.#drainPromise === undefined) this.#triggerDrain();
    } else if (!this.#drainScheduled && this.#drainPromise === undefined) {
      this.#scheduleMicrotaskDrain();
    }
  }

  #writeDirect(input: string, alreadyHasEol: boolean): void {
    if (this.#closing || this.#closed) return;
    const text = alreadyHasEol ? input : `${input}${this.#eol}`;

    if (this.#useRope) {
      // 快路径：大阈值下直接进行 O(1) 字符串 Rope 追加，零逐行原生边界跨越。
      if (
        this.#highWaterMark >= 1024 &&
        this.#queuedBytes + this.#inFlightBytes + text.length * 3 <= this.#maxBufferBytes
      ) {
        this.#bufStr += text;
        this.#queuedBytes += text.length;
        this.#scheduleOrDrain();
        return;
      }

      // 精确边界路径：在临近 maxBufferBytes 或极小 highWaterMark 时校对精确 UTF-8 字节数。
      const failed = this.#failedBytes();
      const currentStrBytes = this.#bufStr.length > 0 ? Buffer.byteLength(this.#bufStr, "utf8") : 0;
      const queued = failed + currentStrBytes;
      const bytes = Buffer.byteLength(text, "utf8");
      if (queued + this.#inFlightBytes + bytes > this.#maxBufferBytes) {
        this.#droppedCount++;
        this.#reportError(
          new LoggerTransportError(
            `FileTransport buffer limit (${this.#maxBufferBytes} bytes) exceeded; dropping log record.`,
            { transport: this.name },
          ),
        );
        return;
      }
      this.#bufStr += text;
      this.#queuedBytes = queued + bytes;
      this.#scheduleOrDrain();
      return;
    }

    // 轮转模式：精确保留单条 UTF-8 字节缓冲与时间戳。
    const strBytes = Buffer.byteLength(input, "utf8");
    const bytes = alreadyHasEol ? Buffer.byteLength(text, "utf8") : strBytes + this.#eolLen;

    if (this.#queuedBytes + this.#inFlightBytes + bytes > this.#maxBufferBytes) {
      this.#droppedCount++;
      this.#reportError(
        new LoggerTransportError(
          `FileTransport buffer limit (${this.#maxBufferBytes} bytes) exceeded; dropping log record.`,
          { transport: this.name },
        ),
      );
      return;
    }

    let data: Buffer;
    if (alreadyHasEol) {
      data = Buffer.from(text, "utf8");
    } else {
      data = Buffer.allocUnsafe(bytes);
      const written = data.write(input, 0, "utf8");
      this.#eolBuf.copy(data, written);
    }

    // 仅在启用按天轮转时于热路径采样时钟；纯按大小轮转延迟至实际轮转时再读取时间。
    this.#queue.push({ data, bytes: data.byteLength, timestampMs: this.#daily ? this.#now() : 0 });
    this.#queuedBytes += data.byteLength;
    this.#scheduleOrDrain();
  }

  /** 刷出所有已入队日志并等待底层写入完成。 */
  async flush(): Promise<void> {
    if (this.#hasPending() || this.#drainPromise) {
      await this.#runDrain(true);
    }
  }

  /** 刷盘所有待写入日志、停止定时器并关闭文件句柄（幂等）。 */
  async close(): Promise<void> {
    if (this.#closing || this.#closed) {
      if (this.#drainPromise) {
        await this.#drainPromise.catch(() => {});
      }
      return;
    }
    // 先置 `#closing` 拒绝新写入，但允许排空期内的最后一次轮转正常重新打开句柄；排空后再关闭句柄。
    this.#closing = true;
    if (this.#flushTimer !== undefined) {
      clearInterval(this.#flushTimer);
      this.#flushTimer = undefined;
    }
    try {
      await this.#runDrain(true);
    } finally {
      this.#closed = true;
      await this.#closeHandle();
    }
  }

  #reportError(error: unknown): void {
    if (!this.#onError) return;
    try {
      this.#onError(error);
    } catch {
      // 错误处理器自身异常必须隔离。
    }
  }

  #triggerDrain(): void {
    void this.#runDrain(false).catch(() => {
      // 错误已在 #drainLoop 中统一通过 #reportError 上报一次，避免重复回调。
    });
  }

  /** 单串行排空锁：确保任意时刻只有一个异步写入/轮转循环在操作文件句柄。 */
  #runDrain(rethrow: boolean): Promise<void> {
    if (!this.#drainPromise) {
      this.#drainPromise = this.#drainLoop().then(
        () => {
          this.#drainPromise = undefined;
          if (this.#hasPending() && !this.#closing && !this.#closed) {
            this.#triggerDrain();
          }
        },
        (err) => {
          this.#drainPromise = undefined;
          throw err;
        },
      );
    }
    const current = this.#drainPromise;
    return rethrow
      ? current.then(async () => {
          // 若排空期间又有新日志进入队列，递归排空直至队列为空。
          if (this.#hasPending()) {
            await this.#runDrain(true);
          }
        })
      : current;
  }

  async #drainLoop(): Promise<void> {
    if (this.#useRope) {
      while (this.#failedBufs.length > 0 || this.#bufStr.length > 0) {
        // 无失败重试积压的快路径：直接以回调式 fs.write(fd, str, null, "utf8") 落盘，消除 Buffer.from 拷贝与 fs/promises 封装开销。
        if (this.#failedBufs.length === 0) {
          const str = this.#bufStr;
          this.#bufStr = "";
          const estBytes =
            this.#highWaterMark >= 1024 && str.length * 3 <= this.#maxBufferBytes
              ? str.length
              : Buffer.byteLength(str, "utf8");
          this.#queuedBytes = 0;
          this.#inFlightBytes = estBytes;

          try {
            await this.#ensureOpenFd();
            const written = await writeFdString(this.#fd!, str);
            this.#currentFileBytes += written;
            this.#inFlightBytes = 0;
            continue;
          } catch (cause) {
            const buf = Buffer.from(str, "utf8");
            const unwrittenBytes = buf.byteLength;
            this.#inFlightBytes = 0;
            if (
              !this.#closed &&
              !this.#closing &&
              this.#queuedBytes + unwrittenBytes <= this.#maxBufferBytes
            ) {
              this.#failedBufs = [buf, ...this.#failedBufs];
              this.#queuedBytes += unwrittenBytes;
            } else {
              this.#droppedCount += 1;
            }
            const transportError =
              cause instanceof LoggerTransportError
                ? cause
                : new LoggerTransportError(`Failed to write log file "${this.#filePath}".`, {
                    transport: this.name,
                    cause,
                  });
            this.#reportError(transportError);
            throw transportError;
          }
        }

        const chunks: Uint8Array[] = [];
        for (let i = 0; i < this.#failedBufs.length; i++) {
          chunks.push(this.#failedBufs[i]!);
        }
        this.#failedBufs = [];
        const str = this.#bufStr;
        this.#bufStr = "";
        if (str.length > 0) {
          chunks.push(Buffer.from(str, "utf8"));
        }
        let batchBytes = 0;
        for (let i = 0; i < chunks.length; i++) {
          batchBytes += chunks[i]!.byteLength;
        }
        this.#queuedBytes = 0;
        this.#inFlightBytes = batchBytes;

        let flushedIndex = 0;
        try {
          await this.#ensureOpenFd();
          for (let i = 0; i < chunks.length; i++) {
            const seg = chunks[i]!;
            await writeFdBuffer(this.#fd!, seg);
            this.#currentFileBytes += seg.byteLength;
            this.#inFlightBytes = Math.max(0, this.#inFlightBytes - seg.byteLength);
            flushedIndex = i + 1;
          }
        } catch (cause) {
          const unwritten = flushedIndex === 0 ? chunks : chunks.slice(flushedIndex);
          let unwrittenBytes = 0;
          for (let i = 0; i < unwritten.length; i++) {
            unwrittenBytes += unwritten[i]!.byteLength;
          }
          this.#inFlightBytes = 0;

          if (
            unwritten.length > 0 &&
            !this.#closed &&
            !this.#closing &&
            this.#queuedBytes + unwrittenBytes <= this.#maxBufferBytes
          ) {
            this.#failedBufs = unwritten.concat(this.#failedBufs);
            this.#queuedBytes += unwrittenBytes;
          } else if (unwritten.length > 0) {
            this.#droppedCount += unwritten.length;
          }

          const transportError =
            cause instanceof LoggerTransportError
              ? cause
              : new LoggerTransportError(`Failed to write log file "${this.#filePath}".`, {
                  transport: this.name,
                  cause,
                });
          this.#reportError(transportError);
          throw transportError;
        }
      }
      return;
    }

    while (this.#queue.length > 0) {
      // 取出当前批次队列快照，防止写入期间新日志篡改迭代状态；保留 #inFlightBytes 用于反压上限校验。
      const batch = this.#queue;
      const batchBytes = this.#queuedBytes;
      this.#queue = [];
      this.#queuedBytes = 0;
      this.#inFlightBytes = batchBytes;
      let flushedIndex = 0;

      try {
        await this.#ensureOpen(batch[0]!.timestampMs);

        // 轮转模式：合并相邻无需轮转的片段，触达大小或跨天边界时再切分。
        let pendingChunks: Uint8Array[] = [];
        let pendingBytes = 0;

        const flushSegment = async (nextIndex: number): Promise<void> => {
          if (pendingBytes === 0) return;
          await writeAll(this.#handle!, concatChunks(pendingChunks, pendingBytes));
          this.#currentFileBytes += pendingBytes;
          this.#inFlightBytes = Math.max(0, this.#inFlightBytes - pendingBytes);
          flushedIndex = nextIndex;
          pendingChunks = [];
          pendingBytes = 0;
        };

        for (let i = 0; i < batch.length; i++) {
          const chunk = batch[i]!;
          let nextDayWindow: DayWindow | undefined;
          if (
            this.#daily &&
            (this.#currentDateKey === undefined ||
              chunk.timestampMs >= this.#nextDayBoundaryMs ||
              chunk.timestampMs < this.#currentDayStartMs)
          ) {
            nextDayWindow = computeDayWindow(chunk.timestampMs, this.#timezone);
          }

          const needsDailyRotate =
            nextDayWindow !== undefined &&
            this.#currentDateKey !== undefined &&
            nextDayWindow.dateKey !== this.#currentDateKey &&
            this.#currentFileBytes + pendingBytes > 0;

          const needsSizeRotate =
            this.#maxSize !== undefined &&
            this.#currentFileBytes + pendingBytes > 0 &&
            this.#currentFileBytes + pendingBytes + chunk.bytes > this.#maxSize;

          if (needsDailyRotate || needsSizeRotate) {
            await flushSegment(i);
            const rotateNowMs = this.#daily ? chunk.timestampMs : this.#now();
            const archiveDateKey =
              this.#currentDateKey ?? formatDateKey(rotateNowMs, this.#timezone);
            await this.#rotateActiveFile(
              needsDailyRotate ? "daily" : "size",
              archiveDateKey,
              rotateNowMs,
            );
            if (nextDayWindow !== undefined) {
              this.#applyDayWindow(nextDayWindow);
            }
          } else if (nextDayWindow !== undefined) {
            this.#applyDayWindow(nextDayWindow);
          }

          pendingChunks.push(chunk.data);
          pendingBytes += chunk.bytes;
        }

        await flushSegment(batch.length);
      } catch (cause) {
        const unwritten = flushedIndex === 0 ? batch : batch.slice(flushedIndex);
        let unwrittenBytes = 0;
        for (let i = 0; i < unwritten.length; i++) {
          unwrittenBytes += unwritten[i]!.bytes;
        }
        this.#inFlightBytes = 0;

        if (
          unwritten.length > 0 &&
          !this.#closed &&
          !this.#closing &&
          this.#queuedBytes + unwrittenBytes <= this.#maxBufferBytes
        ) {
          // 写入或轮转（如 Windows rename EBUSY/EPERM）失败时将未落盘批次放回队首等待重试。
          this.#queue = unwritten.concat(this.#queue);
          this.#queuedBytes += unwrittenBytes;
        } else if (unwritten.length > 0) {
          this.#droppedCount += unwritten.length;
        }

        const transportError =
          cause instanceof LoggerTransportError
            ? cause
            : new LoggerTransportError(`Failed to write log file "${this.#filePath}".`, {
                transport: this.name,
                cause,
              });
        this.#reportError(transportError);
        throw transportError;
      }
    }
  }

  #applyDayWindow(window: DayWindow): void {
    this.#currentDateKey = window.dateKey;
    this.#currentDayStartMs = window.startMs;
    this.#nextDayBoundaryMs = window.nextBoundaryMs;
  }

  async #ensureOpenFd(): Promise<void> {
    if (this.#fd !== undefined) return;
    this.#initialized = true;
    try {
      this.#fd = await openAppendFd(this.#filePath);
      this.#dirEnsured = true;
    } catch (error) {
      const code = (error as { code?: unknown } | null)?.code;
      if (this.#mkdir && !this.#dirEnsured && code === "ENOENT") {
        await mkdir(this.#dirPath, { recursive: true });
        this.#dirEnsured = true;
        this.#fd = await openAppendFd(this.#filePath);
        return;
      }
      throw error;
    }
  }

  async #ensureOpen(nowMs: number): Promise<void> {
    if (this.#handle) return;

    // 无轮转模式跳过 stat() 与预 mkdir()：直接 open("a")，仅在目录不存在（ENOENT）时创建并重试。
    if (this.#useRope) {
      this.#initialized = true;
      try {
        this.#handle = await open(this.#filePath, "a");
        this.#dirEnsured = true;
        return;
      } catch (error) {
        const code = (error as { code?: unknown } | null)?.code;
        if (this.#mkdir && !this.#dirEnsured && code === "ENOENT") {
          await mkdir(this.#dirPath, { recursive: true });
          this.#dirEnsured = true;
          this.#handle = await open(this.#filePath, "a");
          return;
        }
        throw error;
      }
    }

    if (this.#mkdir && !this.#dirEnsured) {
      await mkdir(this.#dirPath, { recursive: true });
      this.#dirEnsured = true;
    }

    if (!this.#initialized) {
      this.#initialized = true;
      try {
        const existing = await stat(this.#filePath);
        this.#currentFileBytes = existing.size;
        if (this.#daily) {
          const existingWindow = computeDayWindow(existing.mtimeMs, this.#timezone);
          const todayWindow = computeDayWindow(nowMs, this.#timezone);
          this.#applyDayWindow(existingWindow);
          // 进程启动时若存量活跃文件属于前一天，先归档再追加今日日志。
          if (existing.size > 0 && existingWindow.dateKey !== todayWindow.dateKey) {
            await this.#rotateActiveFile("daily", existingWindow.dateKey, nowMs);
            this.#applyDayWindow(todayWindow);
          } else if (existingWindow.dateKey !== todayWindow.dateKey) {
            this.#applyDayWindow(todayWindow);
          }
        }
      } catch {
        this.#currentFileBytes = 0;
        if (this.#daily) {
          this.#applyDayWindow(computeDayWindow(nowMs, this.#timezone));
        }
      }
    } else if (this.#daily && this.#currentDateKey === undefined) {
      this.#applyDayWindow(computeDayWindow(nowMs, this.#timezone));
    }

    // 以追加模式打开（若启动跨天轮转已打开句柄则直接复用，防止句柄泄漏）。
    if (!this.#handle) {
      this.#handle = await open(this.#filePath, "a");
    }
  }

  async #closeHandle(): Promise<void> {
    const fd = this.#fd;
    if (fd !== undefined) {
      this.#fd = undefined;
      await closeFd(fd);
    }
    const handle = this.#handle;
    if (!handle) return;
    this.#handle = undefined;
    await handle.close();
  }

  /**
   * 执行安全轮转：先关闭活跃句柄（确保 Windows 上 `rename` 不受文件锁阻断），
   * 重命名为不冲突的归档文件，按 `maxFiles` 清理旧归档，再重新打开新活跃文件。
   */
  async #rotateActiveFile(
    reason: "daily" | "size",
    dateKey: string,
    timestampMs: number,
  ): Promise<void> {
    await this.#closeHandle();

    if (await fileExists(this.#filePath)) {
      const archivePath = await this.#allocateArchivePath(reason, dateKey, timestampMs);
      await rename(this.#filePath, archivePath);
    }

    this.#currentFileBytes = 0;

    if (this.#maxFiles !== undefined) {
      await this.#pruneArchives();
    }

    if (!this.#closed) {
      this.#handle = await open(this.#filePath, "a");
    }
  }

  /** 首次按序号归档前扫描目录内已有历史归档最大序号，避免重启后线性 `stat()` 探测 `1..N`。 */
  async #initRotationSequence(): Promise<void> {
    if (this.#sequenceInitialized) return;
    this.#sequenceInitialized = true;
    try {
      const entries = await readdir(this.#dirPath);
      let maxSeq = this.#rotationSequence;
      for (let i = 0; i < entries.length; i++) {
        const match = this.#archiveSequencePattern.exec(entries[i]!);
        if (!match) continue;
        const seq = Number(match[1]);
        if (Number.isSafeInteger(seq) && seq > maxSeq) {
          maxSeq = seq;
        }
      }
      this.#rotationSequence = maxSeq;
    } catch {
      // 目录读取失败时回退从当前序号递增，并依赖 fileExists 防止覆盖。
    }
  }

  async #allocateArchivePath(
    reason: "daily" | "size",
    dateKey: string,
    timestampMs: number,
  ): Promise<string> {
    if (reason === "daily") {
      const primary = join(this.#dirPath, `${this.#baseName}.${dateKey}${this.#extName}`);
      if (!(await fileExists(primary))) {
        return primary;
      }
    }

    await this.#initRotationSequence();

    const prefix = this.#daily ? dateKey : formatTimestampToken(timestampMs, this.#timezone);
    for (;;) {
      this.#rotationSequence++;
      const candidate = join(
        this.#dirPath,
        `${this.#baseName}.${prefix}.${this.#rotationSequence}${this.#extName}`,
      );
      if (!(await fileExists(candidate))) {
        return candidate;
      }
    }
  }

  async #pruneArchives(): Promise<void> {
    if (this.#maxFiles === undefined) return;
    const entries = await readdir(this.#dirPath);
    const activeName = basename(this.#filePath);
    const matched = entries.filter(
      (name) => name !== activeName && this.#archivePattern.test(name),
    );
    if (matched.length <= this.#maxFiles) return;

    const stats = await Promise.all(
      matched.map(async (name) => {
        const fullPath = join(this.#dirPath, name);
        try {
          const info = await stat(fullPath);
          return { name, fullPath, mtimeMs: info.mtimeMs };
        } catch {
          return undefined;
        }
      }),
    );

    const valid = stats.filter(
      (item): item is { name: string; fullPath: string; mtimeMs: number } => item !== undefined,
    );
    // 按修改时间升序排序，同一毫秒内按序号/文件名升序（最旧在前）。
    valid.sort((a, b) => {
      if (a.mtimeMs !== b.mtimeMs) return a.mtimeMs - b.mtimeMs;
      return a.name.localeCompare(b.name, "en", { numeric: true });
    });

    const excess = valid.length - this.#maxFiles;
    for (let i = 0; i < excess; i++) {
      try {
        await unlink(valid[i]!.fullPath);
      } catch {
        // 并发清理时文件可能已被移除，忽略即可。
      }
    }
  }
}
