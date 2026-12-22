// @sunxjs/transform-ignore
import { HttpDefinitionError } from "../errors/index.ts";

export interface SseEvent {
  readonly id?: string;
  readonly event?: string;
  readonly data: unknown;
  readonly retry?: number;
}

export interface SseOptions {
  readonly heartbeatMs?: number;
  readonly maxQueueSize?: number;
  readonly onBackpressure?: "drop" | "error";
}

export type SseResult = SseStream | AsyncIterable<SseEvent> | Response;

interface HeartbeatBucket {
  readonly timer: ReturnType<typeof setInterval>;
  readonly streams: Set<SseStream>;
}

const heartbeatBuckets = new Map<number, HeartbeatBucket>();

const enc = new TextEncoder();
const EMPTY_COMMENT = enc.encode(": \n\n");
const CLOSED = Symbol("sunx.sse.closed");
const MAX_HB = 2_147_483_647;
const LINE_BREAK = /\r\n|\r|\n/;
const SSE_HEADERS: Readonly<Record<string, string>> = Object.freeze({
  "content-type": "text/event-stream",
  "cache-control": "no-cache, no-transform",
  connection: "keep-alive",
});

function frameEvent(e: SseEvent): Uint8Array {
  let out = "";
  if (e.id !== undefined) {
    if (/[\r\n\0]/.test(e.id))
      throw new HttpDefinitionError("SSE event id must not contain CR, LF, or NUL characters.");
    out += `id: ${e.id}\n`;
  }
  if (e.event !== undefined) {
    if (/[\r\n]/.test(e.event))
      throw new HttpDefinitionError("SSE event name must not contain CR or LF characters.");
    out += `event: ${e.event}\n`;
  }
  if (e.retry !== undefined) {
    if (!Number.isInteger(e.retry) || e.retry < 0)
      throw new HttpDefinitionError("SSE event retry must be a non-negative integer.");
    out += `retry: ${e.retry}\n`;
  }
  const data =
    typeof e.data === "string"
      ? e.data
      : e.data === undefined
        ? ""
        : (JSON.stringify(e.data) ?? "");
  for (const line of data.split(LINE_BREAK)) out += `data: ${line}\n`;
  return enc.encode(`${out}\n`);
}

export class SseStream {
  readonly #body: ReadableStream<Uint8Array>;
  #controller: ReadableStreamDefaultController<Uint8Array> | undefined;
  readonly #heartbeatMs: number;
  readonly #maxQueueSize: number | undefined;
  readonly #onBackpressure: "drop" | "error";
  #closed = false;
  #lastEventId: string | undefined;
  readonly #gone = new AbortController();
  readonly #closeCallbacks = new Set<() => void>();
  #drained: (() => void) | undefined;

  constructor(options: SseOptions = {}) {
    const hb = options.heartbeatMs ?? 15_000;
    if (!Number.isFinite(hb) || hb < 0 || hb > MAX_HB) {
      throw new HttpDefinitionError(
        `SSE heartbeatMs must be a finite number between 0 and ${MAX_HB}.`,
      );
    }
    const maxQueueSize = options.maxQueueSize;
    if (maxQueueSize !== undefined && (!Number.isInteger(maxQueueSize) || maxQueueSize <= 0)) {
      throw new HttpDefinitionError("SSE maxQueueSize must be a positive integer.");
    }
    const onBackpressure = options.onBackpressure ?? "drop";
    if (onBackpressure !== "drop" && onBackpressure !== "error") {
      throw new HttpDefinitionError('SSE onBackpressure must be "drop" or "error".');
    }
    this.#heartbeatMs = hb;
    this.#maxQueueSize = maxQueueSize;
    this.#onBackpressure = onBackpressure;
    this.#body = new ReadableStream<Uint8Array>(
      {
        start: (c) => {
          this.#controller = c;
        },
        pull: () => {
          const d = this.#drained;
          this.#drained = undefined;
          d?.();
        },
        cancel: () => this.#finish(false),
      },
      maxQueueSize === undefined
        ? undefined
        : new CountQueuingStrategy({ highWaterMark: maxQueueSize }),
    );
    this.comment();
    if (hb > 0) {
      let bucket = heartbeatBuckets.get(hb);
      if (!bucket) {
        const streams = new Set<SseStream>();
        const timer = setInterval(() => {
          for (const s of [...streams]) s.#sendHeartbeat();
        }, hb);
        timer.unref?.();
        bucket = { timer, streams };
        heartbeatBuckets.set(hb, bucket);
      }
      bucket.streams.add(this);
    }
  }

  static from(events: AsyncIterable<SseEvent>, options: SseOptions = {}): SseStream {
    const stream = new SseStream(options);
    const it = events[Symbol.asyncIterator]();
    let returned = false,
      completed = false;
    let cancelWait: (() => void) | undefined;
    const stopIt = () => {
      if (returned || completed) return;
      returned = true;
      try {
        const res = it.return?.();
        if (res && typeof (res as PromiseLike<unknown>).then === "function")
          void Promise.resolve(res).catch(() => undefined);
      } catch {
        /* isolate */
      }
    };
    const off = stream.onClose(() => {
      const c = cancelWait;
      cancelWait = undefined;
      c?.();
      stopIt();
    });
    void (async () => {
      try {
        while (!stream.#closed) {
          const nextP = it.next();
          if (stream.#closed) {
            nextP.catch(() => undefined);
            stopIt();
            break;
          }
          const step = await new Promise<IteratorResult<SseEvent> | typeof CLOSED>(
            (resolve, reject) => {
              let done = false;
              cancelWait = () => {
                if (!done) {
                  done = true;
                  resolve(CLOSED);
                }
              };
              nextP.then(
                (r) => {
                  if (!done) {
                    done = true;
                    cancelWait = undefined;
                    resolve(r);
                  }
                },
                (e) => {
                  if (!done) {
                    done = true;
                    cancelWait = undefined;
                    reject(e);
                  }
                },
              );
            },
          );
          if (step === CLOSED || stream.#closed) {
            stopIt();
            break;
          }
          if (step.done) {
            completed = true;
            break;
          }
          stream.send(step.value);
          if (stream.#closed) {
            stopIt();
            break;
          }
          if ((stream.#controller?.desiredSize ?? 0) <= 0) {
            await new Promise<void>((r) => {
              stream.#drained = r;
            });
          }
        }
      } catch {
        stopIt();
      } finally {
        cancelWait = undefined;
        off();
        stream.close();
      }
    })();
    return stream;
  }

  get signal(): AbortSignal {
    return this.#gone.signal;
  }
  get closed(): boolean {
    return this.#closed;
  }
  get lastEventId(): string | undefined {
    return this.#lastEventId;
  }

  send(event: SseEvent): void {
    if (this.#closed) return;
    this.#write(frameEvent(event));
    if (event.id !== undefined) this.#lastEventId = event.id;
  }

  comment(text = ""): void {
    if (this.#closed) return;
    if (!text) {
      this.#write(EMPTY_COMMENT);
      return;
    }
    let out = "";
    for (const line of text.split(LINE_BREAK)) out += `: ${line}\n`;
    this.#write(enc.encode(`${out}\n`));
  }

  close(): void {
    this.#finish(true);
  }

  onClose(cb: () => void): () => void {
    if (this.#closed) {
      queueMicrotask(() => {
        try {
          cb();
        } catch {
          /* isolate */
        }
      });
      return () => {};
    }
    this.#closeCallbacks.add(cb);
    return () => this.#closeCallbacks.delete(cb);
  }

  toResponse(headers?: Bun.HeadersInit): Response {
    const merged = new Headers(SSE_HEADERS);
    if (headers) for (const [k, v] of new Headers(headers)) merged.set(k, v);
    return new Response(this.#body, { headers: merged });
  }

  #sendHeartbeat(): void {
    if (this.#closed) return;
    if (this.#maxQueueSize !== undefined && (this.#controller?.desiredSize ?? 1) <= 0) return;
    try {
      this.#write(EMPTY_COMMENT);
    } catch {
      this.close();
    }
  }

  #write(chunk: Uint8Array): void {
    if (this.#maxQueueSize !== undefined && (this.#controller?.desiredSize ?? 1) <= 0) {
      if (this.#onBackpressure === "error") {
        throw new HttpDefinitionError("SSE stream queue exceeded maxQueueSize.");
      }
      return;
    }
    try {
      this.#controller?.enqueue(chunk);
    } catch (cause) {
      this.#finish(false);
      if (cause instanceof Error)
        throw new HttpDefinitionError("SSE stream failed to enqueue.", { cause });
      throw cause;
    }
  }

  #finish(closeCtrl: boolean): void {
    if (this.#closed) return;
    this.#closed = true;
    if (this.#heartbeatMs > 0) {
      const bucket = heartbeatBuckets.get(this.#heartbeatMs);
      if (bucket) {
        bucket.streams.delete(this);
        if (bucket.streams.size === 0) {
          clearInterval(bucket.timer);
          heartbeatBuckets.delete(this.#heartbeatMs);
        }
      }
    }
    const d = this.#drained;
    this.#drained = undefined;
    d?.();
    this.#gone.abort(new Error("SSE stream closed"));
    if (closeCtrl) {
      try {
        this.#controller?.close();
      } catch {
        /* ignore */
      }
    }
    const cbs = [...this.#closeCallbacks];
    this.#closeCallbacks.clear();
    for (const cb of cbs) {
      try {
        cb();
      } catch {
        /* isolate */
      }
    }
  }
}
