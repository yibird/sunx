// @sunxjs/transform-ignore
import { HttpError } from "../errors/index.ts";
import { SseStream, type SseEvent } from "./stream.ts";
import { isFunc, isObject } from "@sunxjs/core/internal";

export interface SseTrackableContext {
  readonly signal: AbortSignal;
  deferDispose(): void;
  abort(reason?: unknown): void;
  dispose(): Promise<void> | undefined;
}

const isAsyncIterable = (v: unknown): v is AsyncIterable<SseEvent> =>
  isObject(v) && isFunc((v as { [Symbol.asyncIterator]?: unknown })[Symbol.asyncIterator]);

/**
 * Registers an active `SseStream` on the server's stream map, defers request DI scope disposal
 * until the SSE connection closes, and builds the `text/event-stream` `Response`.
 */
export function trackSseStream<C extends SseTrackableContext>(
  stream: SseStream,
  ctx: C,
  streams: Map<SseStream, C>,
  logDispose: (p: Promise<void> | undefined) => void,
  headers: Bun.HeadersInit | undefined,
): Response {
  ctx.deferDispose();
  streams.set(stream, ctx);
  stream.onClose(() => {
    streams.delete(stream);
    if (!ctx.signal.aborted) ctx.abort(new Error("SSE stream closed"));
    logDispose(ctx.dispose());
  });
  return stream.toResponse(headers);
}

/**
 * Normalizes an `@Sse` / `r.sse` route return value (`SseStream`, `AsyncIterable<SseEvent>`, or
 * raw `Response`) into a tracked SSE `Response`.
 */
export function prepareSseResult<C extends SseTrackableContext>(
  res: unknown,
  ctx: C,
  ensureStreams: () => Map<SseStream, C>,
  logDispose: (p: Promise<void> | undefined) => void,
  headers: Bun.HeadersInit | undefined,
): Response {
  if (res instanceof Response) return res;
  const stream =
    res instanceof SseStream ? res : isAsyncIterable(res) ? SseStream.from(res) : undefined;
  if (!stream) {
    throw new HttpError(500, "SSE handler must return SseStream, AsyncIterable or Response.");
  }
  return trackSseStream(stream, ctx, ensureStreams(), logDispose, headers);
}
