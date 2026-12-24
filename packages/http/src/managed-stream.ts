// @sunxjs/transform-ignore
/** Explicitly keep the request scope alive until a byte stream ends or is cancelled. */
export class ManagedStream {
  readonly #reader: import("node:stream/web").ReadableStreamDefaultReader<Uint8Array>;
  readonly #response: Response;
  #controller!: ReadableStreamDefaultController<Uint8Array>;
  #closed = false;
  #onClose?: () => void;
  #cleanup?: Promise<void>;
  #failure?: { cause: unknown };

  constructor(source: ReadableStream<Uint8Array>, init?: ResponseInit) {
    const body = new ReadableStream<Uint8Array>(
      {
        start: (controller) => {
          this.#controller = controller;
        },
        pull: async (controller) => {
          try {
            const part = await this.#reader.read();
            if (this.#closed) return;
            if (part.done) {
              controller.close();
              this.#finish(false);
            } else controller.enqueue(part.value);
          } catch (cause) {
            if (this.#closed) return;
            this.#failure = { cause };
            controller.error(cause);
            this.#finish(false);
          }
        },
        cancel: (reason) => this.#finish(true, reason),
      },
      { highWaterMark: 0 },
    );
    this.#response = new Response(body, init);
    this.#reader = source.getReader();
  }

  /** @internal */
  get failure() {
    return this.#failure;
  }
  /** @internal */
  get cleanup() {
    return this.#cleanup;
  }
  /** @internal */
  onClose(cb: () => void) {
    if (this.#closed) queueMicrotask(cb);
    else this.#onClose = cb;
  }
  /** @internal */
  close(reason?: unknown) {
    if (this.#closed) return;
    this.#controller.close();
    this.#finish(true, reason);
  }
  /** @internal */
  toResponse(headers?: Bun.HeadersInit): Response {
    if (headers)
      for (const [key, value] of new Headers(headers)) {
        if (!this.#response.headers.has(key)) this.#response.headers.set(key, value);
      }
    return this.#response;
  }
  #finish(cancel: boolean, reason?: unknown) {
    if (this.#closed) return this.#cleanup;
    this.#closed = true;
    if (cancel) this.#cleanup = this.#reader.cancel(reason);
    this.#reader.releaseLock();
    this.#onClose?.();
    this.#onClose = undefined;
    return this.#cleanup;
  }
}
