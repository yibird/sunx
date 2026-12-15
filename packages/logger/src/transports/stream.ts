import type { LogLevel } from "@sunxjs/core";
import { LoggerConfigurationError } from "../errors.ts";
import { assertLogLevel } from "../levels.ts";
import type { LogEntry, LogFormat, LogTransport } from "../types.ts";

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
  #pendingWrite: Promise<void> = Promise.resolve();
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

  write(formatted: string, _entry: LogEntry): void | Promise<void> {
    if (this.#closed) return;
    const text = `${formatted}${this.#eol}`;
    const payload: string | Uint8Array = this.#encoder ? this.#encoder.encode(text) : text;

    if (this.#webWriter) {
      const writer = this.#webWriter;
      const writeOp = this.#pendingWrite.then(() => writer.write(payload));
      this.#pendingWrite = writeOp.catch(() => {});
      return writeOp;
    }

    this.#nodeStream!.write(payload);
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
