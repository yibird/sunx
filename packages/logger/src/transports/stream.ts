import type { LogLevel } from "@sunxjs/core";
import { LoggerConfigurationError, LoggerTransportError } from "../errors.ts";
import { assertLogLevel } from "../levels.ts";
import type { LogEntry, LogFormat, LogTransport } from "../types.ts";

const DEFAULT_MAX_BUFFER_BYTES = 16 * 1024 * 1024;

/** Node / Bun 风格可写流最小契约。 */
export interface NodeWritableLike {
  write(chunk: string | Uint8Array): unknown;
  flush?(): void | Promise<void>;
  end?(): unknown;
  close?(): void | Promise<void>;
}

/** `StreamTransport` 配置选项。 */
export interface StreamTransportOptions {
  /** 目标流：支持 Web 标准 `WritableStream<string | Uint8Array>` 或 Node/Bun 可写流。 */
  readonly stream: WritableStream<string | Uint8Array> | NodeWritableLike;
  /** 传输器名称，默认 `"stream"`。 */
  readonly name?: string;
  /** 可选的单端最低日志级别。 */
  readonly level?: LogLevel;
  /** 可选的单端格式化器。 */
  readonly format?: LogFormat;
  /** 行尾换行符，默认 `"\n"`。 */
  readonly eol?: string;
  /** 写入 Web `WritableStream` 时是否编码为 UTF-8 `Uint8Array`，默认 `false`（直接写字符串）。 */
  readonly encodeUtf8?: boolean;
  /**
   * 是否在 `close()` 时关闭底层流，默认 `false`。
   * 外部传入共享流（如 `process.stdout`）时保持 `false`，防止越权关闭。
   */
  readonly ownsStream?: boolean;
  /** 异步写入队列允许暂存的最大字节数（反压保护），默认 `16 MiB`；超出时丢弃新日志并递增 `droppedCount`。 */
  readonly maxBufferBytes?: number;
  /** 触发反压丢弃或写入异常时的可选错误回调。 */
  readonly onError?: (error: unknown) => void;
}

function isWebWritableStream(stream: unknown): stream is WritableStream<string | Uint8Array> {
  return (
    typeof stream === "object" &&
    stream !== null &&
    typeof (stream as WritableStream).getWriter === "function"
  );
}

/** 通用流输出传输器，同时兼容 Web `WritableStream` 与 Node/Bun 可写流。 */
export class StreamTransport implements LogTransport {
  readonly name: string;
  readonly level?: LogLevel;
  readonly format?: LogFormat;

  readonly #webWriter: WritableStreamDefaultWriter<string | Uint8Array> | undefined;
  readonly #nodeStream: NodeWritableLike | undefined;
  readonly #eol: string;
  readonly #encoder: TextEncoder | undefined;
  readonly #ownsStream: boolean;
  readonly #maxBufferBytes: number;
  readonly #onError: ((error: unknown) => void) | undefined;
  #pendingWrite: Promise<void> = Promise.resolve();
  #queuedBytes = 0;
  #droppedCount = 0;
  #closed = false;

  constructor(options: StreamTransportOptions) {
    if (!options || typeof options.stream !== "object" || options.stream === null) {
      throw new LoggerConfigurationError("StreamTransport requires a valid stream.");
    }
    this.name = options.name ?? "stream";
    this.level =
      options.level === undefined ? undefined : assertLogLevel(options.level, "transport.level");
    this.format = options.format;
    this.#eol = options.eol ?? "\n";
    this.#ownsStream = options.ownsStream ?? false;
    this.#maxBufferBytes = options.maxBufferBytes ?? DEFAULT_MAX_BUFFER_BYTES;
    if (!Number.isInteger(this.#maxBufferBytes) || this.#maxBufferBytes < 1) {
      throw new LoggerConfigurationError(
        "StreamTransport maxBufferBytes must be a positive integer.",
      );
    }
    this.#onError = options.onError;
    this.#encoder = options.encodeUtf8 ? new TextEncoder() : undefined;

    if (isWebWritableStream(options.stream)) {
      this.#webWriter = options.stream.getWriter();
    } else if (typeof options.stream.write === "function") {
      this.#nodeStream = options.stream;
    } else {
      throw new LoggerConfigurationError(
        "StreamTransport stream must implement write() or getWriter().",
      );
    }
  }

  /** 因触发 `maxBufferBytes` 反压上限而丢弃的日志条数。 */
  get droppedCount(): number {
    return this.#droppedCount;
  }

  write(formatted: string, _entry: LogEntry): void | Promise<void> {
    if (this.#closed) return;
    const text = `${formatted}${this.#eol}`;
    const payload: string | Uint8Array = this.#encoder ? this.#encoder.encode(text) : text;
    const bytes =
      typeof payload === "string" ? Buffer.byteLength(payload, "utf8") : payload.byteLength;

    if (this.#webWriter) {
      if (this.#queuedBytes + bytes > this.#maxBufferBytes) {
        this.#droppedCount++;
        this.#reportError(
          new LoggerTransportError(
            `StreamTransport buffer limit (${this.#maxBufferBytes} bytes) exceeded; dropping log record.`,
            { transport: this.name },
          ),
        );
        return;
      }
      this.#queuedBytes += bytes;
      const writer = this.#webWriter;
      const writeOp = this.#pendingWrite
        .then(() => writer.write(payload))
        .finally(() => {
          this.#queuedBytes = Math.max(0, this.#queuedBytes - bytes);
        });
      this.#pendingWrite = writeOp.catch(() => {});
      return writeOp;
    }

    if (bytes > this.#maxBufferBytes) {
      this.#droppedCount++;
      this.#reportError(
        new LoggerTransportError(
          `StreamTransport buffer limit (${this.#maxBufferBytes} bytes) exceeded; dropping log record.`,
          { transport: this.name },
        ),
      );
      return;
    }

    this.#nodeStream!.write(payload);
  }

  #reportError(error: unknown): void {
    if (!this.#onError) return;
    try {
      this.#onError(error);
    } catch {
      // 错误处理器自身异常必须隔离。
    }
  }

  async flush(): Promise<void> {
    if (this.#webWriter) {
      await this.#pendingWrite;
      return;
    }
    if (this.#nodeStream?.flush) {
      await this.#nodeStream.flush();
    }
  }

  async close(): Promise<void> {
    if (this.#closed) return;
    this.#closed = true;

    if (this.#webWriter) {
      await this.#pendingWrite;
      if (this.#ownsStream) {
        await this.#webWriter.close();
      } else {
        this.#webWriter.releaseLock();
      }
      return;
    }

    if (this.#nodeStream?.flush) {
      await this.#nodeStream.flush();
    }
    if (this.#ownsStream && this.#nodeStream) {
      if (typeof this.#nodeStream.close === "function") {
        await this.#nodeStream.close();
      } else if (typeof this.#nodeStream.end === "function") {
        await new Promise<void>((resolve, reject) => {
          try {
            const ret = this.#nodeStream!.end!();
            if (ret && typeof (ret as PromiseLike<unknown>).then === "function") {
              Promise.resolve(ret).then(() => resolve(), reject);
            } else {
              resolve();
            }
          } catch (error) {
            reject(error);
          }
        });
      }
    }
  }
}
