import { HttpDefinitionError } from "../error/errors.ts";
import type { SseEvent, SseOptions } from "./types.ts";

const encoder = new TextEncoder();
const EMPTY_COMMENT_FRAME = encoder.encode(": \n\n");
const CLOSED_SENTINEL = Symbol("sunx.sse.closed");
const DEFAULT_HEARTBEAT_MS = 15_000;
/** 定时器允许的最大 32 位有符号毫秒数，防止 `Infinity` 或超大值溢出为 1ms 死循环。 */
const MAX_HEARTBEAT_MS = 2_147_483_647;
const LINE_BREAK_PATTERN = /\r\n|\r|\n/;
const INVALID_ID_PATTERN = /[\r\n\0]/;
const INVALID_EVENT_PATTERN = /[\r\n]/;

const SSE_HEADERS: Readonly<Record<string, string>> = Object.freeze({
  "content-type": "text/event-stream",
  "cache-control": "no-cache, no-transform",
  connection: "keep-alive",
});

/** 编码 SSE 注释帧：每行统一加 `: ` 前缀，防止换行符注入伪造字段；空心跳复用模块级常量帧。 */
function frameComment(text = ""): Uint8Array {
  if (text === "") return EMPTY_COMMENT_FRAME;
  let out = "";
  for (const line of text.split(LINE_BREAK_PATTERN)) out += `: ${line}\n`;
  return encoder.encode(`${out}\n`);
}

/** 校验并编码标准 SSE 事件帧；拒绝非法控制字符与负数/非整数 retry。 */
function frameEvent(event: SseEvent): Uint8Array {
  let out = "";
  if (event.id !== undefined) {
    if (INVALID_ID_PATTERN.test(event.id)) {
      throw new HttpDefinitionError("SSE event id must not contain CR, LF, or NUL characters.");
    }
    out += `id: ${event.id}\n`;
  }
  if (event.event !== undefined) {
    if (INVALID_EVENT_PATTERN.test(event.event)) {
      throw new HttpDefinitionError("SSE event name must not contain CR or LF characters.");
    }
    out += `event: ${event.event}\n`;
  }
  if (event.retry !== undefined) {
    if (!Number.isInteger(event.retry) || event.retry < 0) {
      throw new HttpDefinitionError("SSE event retry must be a non-negative integer.");
    }
    out += `retry: ${event.retry}\n`;
  }
  let data: string;
  if (typeof event.data === "string") {
    data = event.data;
  } else if (event.data === undefined) {
    data = "";
  } else {
    const serialized = JSON.stringify(event.data);
    data = serialized === undefined ? "" : serialized;
  }
  // 按 CR/LF/CRLF 全覆盖分行，避免单独的 `\r` 逃逸为新 SSE 字段。
  for (const line of data.split(LINE_BREAK_PATTERN)) out += `data: ${line}\n`;
  return encoder.encode(`${out}\n`);
}

/** 基于 ReadableStream 的 SSE 响应；支持心跳、断开信号、背压和关闭回调。 */
export class SseStream {
  readonly #body: ReadableStream<Uint8Array>;
  #controller: ReadableStreamDefaultController<Uint8Array> | undefined;
  #timer: ReturnType<typeof setInterval> | undefined;
  #closed = false;
  #lastEventId: string | undefined;
  readonly #gone = new AbortController();
  readonly #closeCallbacks = new Set<() => void>();
  #drained: (() => void) | undefined;

  constructor(options: SseOptions = {}) {
    const heartbeatMs = options.heartbeatMs ?? DEFAULT_HEARTBEAT_MS;
    if (!Number.isFinite(heartbeatMs) || heartbeatMs < 0 || heartbeatMs > MAX_HEARTBEAT_MS) {
      throw new HttpDefinitionError(
        `SSE heartbeatMs must be a finite number between 0 and ${MAX_HEARTBEAT_MS}.`,
      );
    }
    this.#body = new ReadableStream<Uint8Array>({
      start: (controller) => {
        this.#controller = controller;
      },
      pull: () => {
        const drained = this.#drained;
        this.#drained = undefined;
        drained?.();
      },
      cancel: () => {
        this.#finish(false);
      },
    });
    // 构造后立即写入一条空注释，帮助代理/客户端尽早确认流已建立。
    this.comment();
    if (heartbeatMs > 0) {
      this.#timer = setInterval(() => {
        try {
          this.comment();
        } catch {
          // 下游已异常关闭时安全收尾，避免定时器回调未捕获异常击穿进程。
          this.close();
        }
      }, heartbeatMs);
      this.#timer.unref?.();
    }
  }

  /**
   * 将 `AsyncIterable<SseEvent>` 转为支持背压的 `SseStream`。
   * 客户端断开或主动关闭时会立即解除背压等待并调用底层 `iterator.return()`，
   * 确保用户异步生成器的 `finally` 清理逻辑可靠执行。
   */
  static from(events: AsyncIterable<SseEvent>, options: SseOptions = {}): SseStream {
    const stream = new SseStream(options);
    const iterator = events[Symbol.asyncIterator]();
    let returned = false;
    let completed = false;

    const returnIterator = (): void => {
      if (returned || completed) return;
      returned = true;
      try {
        const cleanup = iterator.return?.();
        if (cleanup && typeof (cleanup as PromiseLike<unknown>).then === "function") {
          void Promise.resolve(cleanup).catch(() => undefined);
        }
      } catch {
        // 忽略关闭阶段迭代器清理抛错，避免未捕获异常。
      }
    };

    // 使用单一可复用关闭槽位替代在共享 closedPromise 上重复 Promise.race，避免长连接高频推送引发 O(N) 反应链泄漏。
    let cancelWait: (() => void) | undefined;
    const unsubscribe = stream.onClose(() => {
      const cancel = cancelWait;
      cancelWait = undefined;
      cancel?.();
      returnIterator();
    });

    void (async () => {
      try {
        while (!stream.#closed) {
          const nextPromise = iterator.next();
          if (stream.#closed) {
            nextPromise.catch(() => undefined);
            returnIterator();
            break;
          }
          const step = await new Promise<IteratorResult<SseEvent> | typeof CLOSED_SENTINEL>(
            (resolve, reject) => {
              let settled = false;
              cancelWait = () => {
                if (settled) return;
                settled = true;
                resolve(CLOSED_SENTINEL);
              };
              nextPromise.then(
                (res) => {
                  if (settled) return;
                  settled = true;
                  cancelWait = undefined;
                  resolve(res);
                },
                (err) => {
                  if (settled) return;
                  settled = true;
                  cancelWait = undefined;
                  reject(err);
                },
              );
            },
          );
          if (step === CLOSED_SENTINEL || stream.#closed) {
            returnIterator();
            break;
          }
          if (step.done) {
            completed = true;
            break;
          }
          stream.send(step.value);
          if (stream.#closed) {
            returnIterator();
            break;
          }
          await stream.#backpressure();
        }
      } catch {
        returnIterator();
      } finally {
        cancelWait = undefined;
        unsubscribe();
        stream.close();
      }
    })();

    return stream;
  }

  /** 流关闭或客户端断开时触发的取消信号。 */
  get signal(): AbortSignal {
    return this.#gone.signal;
  }

  /** 流是否已经关闭。 */
  get closed(): boolean {
    return this.#closed;
  }

  /** 最近一次成功发送的事件 `id`。 */
  get lastEventId(): string | undefined {
    return this.#lastEventId;
  }

  /** 发送一条 SSE 事件帧；流已关闭时静默忽略。 */
  send(event: SseEvent): void {
    if (this.#closed) return;
    const chunk = frameEvent(event);
    this.#write(chunk);
    if (event.id !== undefined) this.#lastEventId = event.id;
  }

  /** 发送一条 SSE 注释帧（可用于心跳或诊断）；流已关闭时静默忽略。 */
  comment(text = ""): void {
    if (!this.#closed) this.#write(frameComment(text));
  }

  /** 幂等关闭流、停止心跳、中止 `signal` 并触发全部 `onClose` 回调。 */
  close(): void {
    this.#finish(true);
  }

  /** 注册流关闭时的清理回调（已关闭时通过微任务触发），返回取消订阅函数。 */
  onClose(callback: () => void): () => void {
    if (this.#closed) {
      queueMicrotask(() => {
        try {
          callback();
        } catch {
          // 隔离晚注册回调异常，避免未捕获微任务错误。
        }
      });
      return () => {};
    }
    this.#closeCallbacks.add(callback);
    return () => this.#closeCallbacks.delete(callback);
  }

  /** 将当前 SSE 流包装为标准 `Response`，可选合并自定义响应头。 */
  toResponse(headers?: Bun.HeadersInit): Response {
    const merged = new Headers(SSE_HEADERS);
    if (headers) for (const [key, value] of new Headers(headers)) merged.set(key, value);
    return new Response(this.#body, { headers: merged });
  }

  #write(chunk: Uint8Array): void {
    try {
      this.#controller?.enqueue(chunk);
    } catch (cause) {
      this.#finish(false);
      if (cause instanceof Error) {
        throw new HttpDefinitionError("SSE stream failed to enqueue.", { cause });
      }
      throw cause;
    }
  }

  #backpressure(): Promise<void> {
    if (this.#closed || (this.#controller?.desiredSize ?? 0) > 0) return Promise.resolve();
    return new Promise((resolve) => {
      this.#drained = resolve;
    });
  }

  #finish(closeController: boolean): void {
    if (this.#closed) return;
    this.#closed = true;
    if (this.#timer !== undefined) {
      clearInterval(this.#timer);
      this.#timer = undefined;
    }
    // 立即唤醒可能挂起在背压上的 `SseStream.from()` 循环，避免流关闭后死锁。
    const drained = this.#drained;
    this.#drained = undefined;
    drained?.();
    this.#gone.abort(new Error("SSE stream closed"));
    if (closeController) {
      try {
        this.#controller?.close();
      } catch {
        // 客户端已断开时 controller 可能已关闭。
      }
    }
    const callbacks = [...this.#closeCallbacks];
    this.#closeCallbacks.clear();
    for (const callback of callbacks) {
      try {
        callback();
      } catch {
        // 隔离用户关闭回调异常，确保框架自身的活跃流移除与请求作用域释放不会中断。
      }
    }
  }
}
