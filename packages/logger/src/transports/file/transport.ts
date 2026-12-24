import { basename, dirname, extname, resolve } from "node:path";
import type { LogLevel } from "@sunxjs/core";
import { LoggerConfigurationError, LoggerTransportError } from "../../errors.ts";
import {
  INTERNAL_DIRECT_WRITE,
  INTERNAL_DIRECT_WRITE_RAW,
  INTERNAL_SYNC_RAW_WRITER,
  INTERNAL_TRANSPORT_EOL,
} from "../../internal.ts";
import { assertLogLevel, type ActiveLogLevel } from "../../levels.ts";
import type { LogEntry, LogFormat, LogTransport } from "../../types.ts";
import { RotatingFile } from "./rotating-file.ts";
import { type FileTransportOptions, parseByteSize } from "./options.ts";
import { type PendingChunk, concatChunks, writeFdString, writeFdBuffer, writeAll } from "./io.ts";
import { escapeRegExp, type DayWindow, formatDateKey, computeDayWindow } from "./rotation.ts";
import { isString } from "@sunxjs/core/internal";

/**
 * 生产级文件日志传输器：
 * - 无轮转模式采用 Rope 字符串批处理 + 单次 UTF-8 编码与单次系统调用落盘（零每行原生边界开销），
 *   并在打开时直接 `open("a")` 仅于 `ENOENT` 时回退 `mkdir`；
 * - 轮转模式保持逐条精确字节边界与时间戳；
 * - 轮转前先释放当前文件句柄再执行原子 `rename`，完全兼容 Windows 与 Linux/macOS；
 * - 支持按大小（`maxSize`）、按天（`daily`）、组合轮转及 `maxFiles` 自动清理历史归档。
 */
export class FileTransport implements LogTransport {
  readonly #file: RotatingFile;

  readonly name: string;
  readonly level?: LogLevel;
  readonly format?: LogFormat;
  readonly [INTERNAL_TRANSPORT_EOL]: string;
  readonly [INTERNAL_SYNC_RAW_WRITER]?: (lineWithEol: string, level: ActiveLogLevel) => void;

  readonly #filePath: string;
  readonly #eol: string;
  readonly #eolBuf: Buffer;
  readonly #eolLen: number;
  readonly #highWaterMark: number;
  readonly #maxBufferBytes: number;
  readonly #flushInterval: number;
  readonly #maxSize: number | undefined;
  readonly #daily: boolean;
  readonly #useRope: boolean;
  readonly #timezone: "local" | "utc";
  readonly #now: () => number;
  readonly #onError: ((error: unknown) => void) | undefined;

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
    if (!options || !isString(options.path) || options.path.trim().length === 0) {
      throw new LoggerConfigurationError("FileTransport requires a non-empty file path.");
    }

    this.name = options.name ?? "file";
    this.level =
      options.level === undefined ? undefined : assertLogLevel(options.level, "transport.level");
    this.format = options.format;

    this.#filePath = resolve(options.path);
    const dirPath = dirname(this.#filePath);
    const extName = extname(this.#filePath);
    const baseName = basename(this.#filePath, extName);
    const escapedBase = escapeRegExp(baseName);
    const escapedExt = escapeRegExp(extName);
    const archivePattern = new RegExp(
      `^${escapedBase}\\.\\d{4}-\\d{2}-\\d{2}(?:T\\d{2}-\\d{2}-\\d{2}-\\d{3})?(?:\\.\\d+)?${escapedExt}$`,
    );
    const archiveSequencePattern = new RegExp(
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

    this.#flushInterval = options.flushInterval ?? 1000;
    if (!Number.isInteger(this.#flushInterval) || this.#flushInterval < 0) {
      throw new LoggerConfigurationError(
        "FileTransport flushInterval must be a non-negative integer.",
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
    let maxFiles: number | undefined;
    if (rotate?.maxFiles !== undefined) {
      if (!Number.isInteger(rotate.maxFiles) || rotate.maxFiles < 1) {
        throw new LoggerConfigurationError(
          `Invalid rotate.maxFiles "${String(rotate.maxFiles)}"; expected a positive integer.`,
        );
      }
      maxFiles = rotate.maxFiles;
    }

    const mkdir = options.mkdir ?? true;
    this.#now = options.now ?? Date.now;
    this.#onError = options.onError;

    if (this.#flushInterval > 0) {
      this.#flushTimer = setInterval(() => {
        if (this.#hasPending() && !this.#closing && !this.#closed) {
          this.#triggerDrain();
        }
      }, this.#flushInterval);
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

    this.#file = new RotatingFile({
      filePath: this.#filePath,
      dirPath,
      baseName,
      extName,
      archivePattern,
      archiveSequencePattern,
      daily: this.#daily,
      useRope: this.#useRope,
      timezone: this.#timezone,
      maxFiles,
      mkdir,
      isClosed: () => this.#closed,
    });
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
    this.#queue.push({ data, bytes: data.byteLength, timestamp: this.#daily ? this.#now() : 0 });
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
      await this.#file.closeHandle();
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
            await this.#file.ensureOpenFd();
            const written = await writeFdString(this.#file.fd!, str);
            this.#file.currentFileBytes += written;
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
          await this.#file.ensureOpenFd();
          for (let i = 0; i < chunks.length; i++) {
            const seg = chunks[i]!;
            await writeFdBuffer(this.#file.fd!, seg);
            this.#file.currentFileBytes += seg.byteLength;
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
        await this.#file.ensureOpen(batch[0]!.timestamp);

        // 轮转模式：合并相邻无需轮转的片段，触达大小或跨天边界时再切分。
        let pendingChunks: Uint8Array[] = [];
        let pendingBytes = 0;

        const flushSegment = async (nextIndex: number): Promise<void> => {
          if (pendingBytes === 0) return;
          await writeAll(this.#file.handle!, concatChunks(pendingChunks, pendingBytes));
          this.#file.currentFileBytes += pendingBytes;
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
            (this.#file.currentDateKey === undefined ||
              chunk.timestamp >= this.#file.nextDayBoundary ||
              chunk.timestamp < this.#file.currentDayStart)
          ) {
            nextDayWindow = computeDayWindow(chunk.timestamp, this.#timezone);
          }

          const needsDailyRotate =
            nextDayWindow !== undefined &&
            this.#file.currentDateKey !== undefined &&
            nextDayWindow.dateKey !== this.#file.currentDateKey &&
            this.#file.currentFileBytes + pendingBytes > 0;

          const needsSizeRotate =
            this.#maxSize !== undefined &&
            this.#file.currentFileBytes + pendingBytes > 0 &&
            this.#file.currentFileBytes + pendingBytes + chunk.bytes > this.#maxSize;

          if (needsDailyRotate || needsSizeRotate) {
            await flushSegment(i);
            const rotateNow = this.#daily ? chunk.timestamp : this.#now();
            const archiveDateKey =
              this.#file.currentDateKey ?? formatDateKey(rotateNow, this.#timezone);
            await this.#file.rotateActiveFile(
              needsDailyRotate ? "daily" : "size",
              archiveDateKey,
              rotateNow,
            );
            if (nextDayWindow !== undefined) {
              this.#file.applyDayWindow(nextDayWindow);
            }
          } else if (nextDayWindow !== undefined) {
            this.#file.applyDayWindow(nextDayWindow);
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
}
