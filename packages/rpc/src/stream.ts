export interface BackpressuredStreamOptions<T> {
  readonly source: AsyncIterable<T> | Iterable<T>;
  readonly signal?: AbortSignal;
  readonly transform: (value: T) => Uint8Array | Promise<Uint8Array>;
  readonly onChunkEnqueued?: () => void;
  readonly onComplete?: (controller: ReadableStreamDefaultController<Uint8Array>) => void;
  readonly onError?: (
    error: unknown,
    controller: ReadableStreamDefaultController<Uint8Array>,
  ) => void | Promise<void>;
  readonly onCancelAbort?: () => void;
  readonly onFinalize?: (error?: unknown) => void | Promise<void>;
  readonly onUnexpectedPumpError?: () => void | Promise<void>;
}

/**
 * 共享背压可读流状态机：
 * - `start()` 必须同步返回（Web Streams 规范下异步 `start` 会阻止 `pull` 触发导致背压死锁）；
 * - 依据 `desiredSize` 与 `pull()` 驱动背压唤醒；
 * - 上游迭代器 `return()` 幂等执行且清理异常不覆盖原始结果；
 * - `signal` 中止或下游 `cancel()` 均同步唤醒等待点并触发一次性收尾。
 */
export function createBackpressuredReadableStream<T>(
  options: BackpressuredStreamOptions<T>,
): ReadableStream<Uint8Array> {
  let canceled = false;
  let activeIterator: AsyncIterator<T> | Iterator<T> | undefined;
  let wakeDrain: (() => void) | undefined;
  const onDrain = (): void => {
    const wake = wakeDrain;
    wakeDrain = undefined;
    wake?.();
  };
  const waitForDrain = (): Promise<void> =>
    new Promise<void>((resolve) => {
      wakeDrain = resolve;
    });

  const abortListener = (): void => onDrain();
  const signal = options.signal;
  signal?.addEventListener("abort", abortListener);

  let closingUpstream: Promise<void> | undefined;
  const closeUpstream = (): Promise<void> =>
    (closingUpstream ??= Promise.resolve().then(async () => {
      try {
        await activeIterator?.return?.();
      } catch {
        /* 清理异常不覆盖流的原始结果 */
      }
    }));

  let finalized = false;
  const finalizeOnce = async (error?: unknown): Promise<void> => {
    if (finalized) return;
    finalized = true;
    signal?.removeEventListener("abort", abortListener);
    await options.onFinalize?.(error);
  };

  const isAborted = (): boolean => canceled || signal?.aborted === true;

  const waitForWritable = async (
    sc: ReadableStreamDefaultController<Uint8Array>,
  ): Promise<boolean> => {
    while (true) {
      const desired = sc.desiredSize;
      if (desired === null) return false;
      if (desired > 0) return true;
      if (isAborted()) return false;
      await waitForDrain();
    }
  };

  const pump = async (sc: ReadableStreamDefaultController<Uint8Array>): Promise<void> => {
    try {
      activeIterator =
        Symbol.asyncIterator in options.source
          ? (options.source as AsyncIterable<T>)[Symbol.asyncIterator]()
          : (options.source as Iterable<T>)[Symbol.iterator]();

      while (!isAborted()) {
        const step = await activeIterator.next();
        if (step.done) break;
        const frame = await options.transform(step.value);
        if (!(await waitForWritable(sc))) break;
        sc.enqueue(frame);
        options.onChunkEnqueued?.();
      }

      await closeUpstream();

      if (!isAborted()) {
        options.onComplete?.(sc);
      }
      try {
        sc.close();
      } catch {
        // 流已被客户端取消
      }
      await finalizeOnce();
    } catch (error) {
      await closeUpstream();
      await options.onError?.(error, sc);
      await finalizeOnce(error);
    }
  };

  return new ReadableStream<Uint8Array>({
    start: (sc) => {
      void pump(sc).catch(() => {
        void options.onUnexpectedPumpError?.();
        void finalizeOnce();
      });
    },
    pull: () => {
      onDrain();
    },
    cancel: async () => {
      canceled = true;
      options.onCancelAbort?.();
      onDrain();
      await closeUpstream();
      await finalizeOnce();
    },
  });
}
