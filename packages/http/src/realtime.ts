// @sunxjs/transform-ignore
import type { ServerWebSocket } from "bun";
import type { ModuleRef, ScopeContext } from "@sunxjs/core";
import { HttpDefinitionError } from "./errors.ts";
import { getGatewayHandlerMetadata, getGatewayMetadata, joinRoutePath } from "./routing.ts";
import { markGateway, markGatewayHandler, type GatewayHandlerKind } from "./routing.ts";
import type { StateKey, UpgradeContext, UpgradeResult } from "./types.ts";

// ---------------------------------------------------------------------------
// SSE Stream
// ---------------------------------------------------------------------------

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

// ---------------------------------------------------------------------------
// WebSocket Decorators & Runtime
// ---------------------------------------------------------------------------

export interface SocketContext<
  D extends Readonly<Record<string, unknown>> = Readonly<Record<string, unknown>>,
> {
  readonly ws: ServerWebSocket<unknown>;
  readonly gateway: string;
  readonly path: string;
  readonly data: Readonly<D>;
  readonly state: Map<symbol, unknown>;
  get<T>(key: StateKey<T>): T | undefined;
  has(key: StateKey<unknown>): boolean;
  set<T>(key: StateKey<T>, value: T): void;
  delete(key: StateKey<unknown>): boolean;
  readonly scope: ScopeContext;
  readonly signal: AbortSignal;
  send(data: string | Uint8Array | ArrayBuffer): void;
  close(code?: number, reason?: string): void;
}

export function WebSocket(path = "") {
  return <T extends abstract new (...args: never[]) => object>(target: T): T => {
    markGateway(target, path);
    return target;
  };
}
export const Gateway = WebSocket;

const wsEvent =
  <F extends Function>(kind: GatewayHandlerKind) =>
  () =>
  <H extends F>(value: H, ctx: ClassMethodDecoratorContext): H => {
    if (typeof ctx.name !== "string") {
      throw new HttpDefinitionError("WebSocket gateway handlers must use a string method name.");
    }
    markGatewayHandler(value, kind);
    return value;
  };

export const OnUpgrade = wsEvent<(ctx: UpgradeContext) => UpgradeResult<any>>("upgrade");
export const OnOpen = wsEvent<(ctx: SocketContext<any>) => void | Promise<void>>("open");
export const OnMessage =
  wsEvent<(ctx: SocketContext<any>, data: any) => void | Promise<void>>("message");
export const OnClose =
  wsEvent<(ctx: SocketContext<any>, code: number, reason: string) => void | Promise<void>>("close");
export const OnPing =
  wsEvent<(ctx: SocketContext<any>, data: Uint8Array) => void | Promise<void>>("ping");
export const OnPong =
  wsEvent<(ctx: SocketContext<any>, data: Uint8Array) => void | Promise<void>>("pong");

const EMPTY_DATA: Readonly<Record<string, unknown>> = Object.freeze({});
export interface GatewaySocketData {
  readonly gatewayId?: number;
  readonly gateway?: GatewayRuntime;
  readonly data?: Readonly<Record<string, unknown>>;
}
export interface GatewayRuntime {
  readonly name: string;
  readonly path: string;
  readonly moduleRef: ModuleRef;
  readonly moduleName: string;
  readonly open?: (ctx: SocketContext) => unknown;
  readonly message?: (ctx: SocketContext, data: string | Uint8Array) => unknown;
  readonly close?: (ctx: SocketContext, code: number, reason: string) => unknown;
  readonly ping?: (ctx: SocketContext, data: Uint8Array) => unknown;
  readonly pong?: (ctx: SocketContext, data: Uint8Array) => unknown;
  readonly upgrade?: (ctx: UpgradeContext) => unknown;
}

class SocketRuntime implements SocketContext {
  readonly gateway: string;
  readonly path: string;
  readonly data: Readonly<Record<string, unknown>>;
  #state: Map<symbol, unknown> | undefined;
  #scope: ScopeContext | undefined;
  #abort: AbortController | undefined;
  #closed = false;

  constructor(
    readonly ws: ServerWebSocket<GatewaySocketData>,
    readonly runtime: GatewayRuntime,
  ) {
    this.gateway = runtime.name;
    this.path = runtime.path;
    this.data = ws.data.data ?? EMPTY_DATA;
  }
  get signal(): AbortSignal {
    if (!this.#abort) {
      this.#abort = new AbortController();
      if (this.#closed) this.#abort.abort(new Error("WebSocket closed"));
    }
    return this.#abort.signal;
  }
  get state(): Map<symbol, unknown> {
    return (this.#state ??= new Map());
  }
  get<T>(k: StateKey<T>): T | undefined {
    return this.#state?.get(k) as T | undefined;
  }
  has(k: StateKey<unknown>): boolean {
    return this.#state?.has(k) ?? false;
  }
  set<T>(k: StateKey<T>, v: T): void {
    this.state.set(k, v);
  }
  delete(k: StateKey<unknown>): boolean {
    return this.#state?.delete(k) ?? false;
  }
  get scope(): ScopeContext {
    if (this.#closed) {
      throw new HttpDefinitionError(
        "Cannot access WebSocket DI scope after the socket connection has been disposed.",
      );
    }
    return (this.#scope ??= this.runtime.moduleRef.createScope("custom"));
  }
  send(data: string | Uint8Array | ArrayBuffer): void {
    this.ws.send(data);
  }
  close(code = 1000, reason = ""): void {
    this.ws.close(code, reason);
  }
  async dispose(): Promise<void> {
    if (this.#closed) return;
    this.#closed = true;
    this.#abort?.abort(new Error("WebSocket closed"));
    const s = this.#scope;
    this.#scope = undefined;
    if (s) await s.dispose();
  }
}

export const createSocketRuntime = (
  ws: ServerWebSocket<GatewaySocketData>,
  runtime?: GatewayRuntime,
): SocketContext & { dispose(): Promise<void> } =>
  new SocketRuntime(ws, runtime ?? ws.data.gateway!);

export function discoverGateway(
  instance: object,
  name: string,
  moduleRef: ModuleRef,
  moduleName: string,
): GatewayRuntime {
  const type = instance.constructor as Function;
  const meta = getGatewayMetadata(type);
  if (!meta)
    throw new HttpDefinitionError(
      `"${name}" is registered as a WebSocket endpoint but is not decorated with @WebSocket.`,
    );
  const handlers = new Map<
    GatewayHandlerKind,
    (ctx: SocketContext, ...args: unknown[]) => unknown
  >();
  const seen = new Set<string>();
  for (
    let proto: object | null = type.prototype as object;
    proto && proto !== Object.prototype;
    proto = Object.getPrototypeOf(proto) as object | null
  ) {
    for (const prop of Object.getOwnPropertyNames(proto)) {
      if (prop === "constructor" || seen.has(prop)) continue;
      seen.add(prop);
      const method = Object.getOwnPropertyDescriptor(proto, prop)?.value;
      if (typeof method !== "function") continue;
      const kind = getGatewayHandlerMetadata(method);
      if (!kind) continue;
      if (handlers.has(kind))
        throw new HttpDefinitionError(`Gateway "${name}" declares more than one ${kind} handler.`);
      handlers.set(kind, (ctx, ...args) =>
        (method as (this: object, ...a: unknown[]) => unknown).call(instance, ctx, ...args),
      );
    }
  }
  if (!handlers.size) throw new HttpDefinitionError(`Gateway "${name}" declares no handlers.`);
  return {
    name,
    path: joinRoutePath(meta.path, "/"),
    moduleRef,
    moduleName,
    open: handlers.get("open") as GatewayRuntime["open"],
    message: handlers.get("message") as GatewayRuntime["message"],
    close: handlers.get("close") as GatewayRuntime["close"],
    ping: handlers.get("ping") as GatewayRuntime["ping"],
    pong: handlers.get("pong") as GatewayRuntime["pong"],
    upgrade: handlers.get("upgrade") as GatewayRuntime["upgrade"],
  };
}
