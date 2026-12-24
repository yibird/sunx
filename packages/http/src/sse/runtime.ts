// @sunxjs/transform-ignore
import type { Logger } from "@sunxjs/core";
import { isFunc, isObject } from "@sunxjs/core/internal";
import { HttpError } from "../errors/http-error.ts";
import { ManagedStream } from "../managed-stream.ts";
import { SseStream, type SseEvent } from "./stream.ts";
import type { RequestContext } from "../context/request-context.ts";

export type TrackedStream = ManagedStream | SseStream;
export const isTrackedStream = (v: unknown): v is TrackedStream =>
  v instanceof SseStream || v instanceof ManagedStream;

export function prepareSseResult(res: unknown): SseStream | Response {
  if (res instanceof Response || res instanceof SseStream) return res;
  if (
    isObject(res) &&
    isFunc((res as { [Symbol.asyncIterator]?: unknown })[Symbol.asyncIterator])
  ) {
    return SseStream.from(res as AsyncIterable<SseEvent>);
  }
  throw new HttpError(500, "SSE handler must return SseStream, AsyncIterable or Response.");
}

/** Separate from activeRequests: the response can be complete while the body is still live. */
export class StreamRegistry {
  readonly #active = new Map<TrackedStream, RequestContext>();
  readonly #pending = new Set<Promise<void>>();
  constructor(private readonly logger: Logger) {}
  get busy() {
    return this.#active.size > 0 || this.#pending.size > 0;
  }
  track(stream: TrackedStream, ctx: RequestContext, headers?: Bun.HeadersInit): Response {
    if (this.#active.has(stream))
      throw new HttpError(500, "Stream already in use", { expose: false });
    const response = stream.toResponse(headers);
    ctx.deferDispose();
    this.#active.set(stream, ctx);
    const off = ctx.onAbort((reason) => stream.close(reason));
    stream.onClose(() => {
      off();
      this.#active.delete(stream);
      if (!ctx.signal.aborted) ctx.abort(new Error("HTTP stream closed"));
      const task = this.#finish(stream, ctx);
      this.#pending.add(task);
      void task.finally(() => this.#pending.delete(task));
    });
    return response;
  }
  async #finish(stream: TrackedStream, ctx: RequestContext): Promise<void> {
    const report = (event: string, cause: unknown) =>
      this.logger.error("HTTP stream failed", cause, {
        event,
        route: ctx.route.path,
        method: ctx.method,
        kind: stream instanceof SseStream ? "sse" : "bytes",
      });
    try {
      if (stream.failure) report("http.stream.producerFailed", stream.failure.cause);
      if (stream.cleanup) await stream.cleanup;
    } catch (cause) {
      report("http.stream.cleanupFailed", cause);
    } finally {
      try {
        await ctx.dispose();
      } catch (cause) {
        report("http.scope.disposeFailed", cause);
      }
    }
  }
  closeAll(reason: Error): void {
    for (const [stream, ctx] of this.#active) {
      ctx.abort(reason);
      stream.close(reason);
    }
  }
  async waitForCleanups(): Promise<void> {
    while (this.#pending.size) await Promise.allSettled([...this.#pending]);
  }
}
