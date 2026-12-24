/** 与 Promise 同化规则一致，对象和函数都可以提供 then。 */
export function isPromiseLike<T = unknown>(value: unknown): value is PromiseLike<T> {
  return (
    value !== null &&
    (typeof value === "object" || typeof value === "function") &&
    typeof (value as PromiseLike<T>).then === "function"
  );
}

/** HTTP 和 Schedule 仅将对象识别为异步结果，函数始终作为同步值处理。 */
export function isThenableObject<T = unknown>(value: unknown): value is PromiseLike<T> {
  return (
    typeof value === "object" &&
    value !== null &&
    typeof (value as PromiseLike<T>).then === "function"
  );
}

/** 隔离旁路回调的异步拒绝，调用方仍负责处理同步异常。 */
export function silenceRejection(value: unknown): void {
  if (isPromiseLike(value)) void Promise.resolve(value).catch(() => undefined);
}

/** 只取消等待，原操作仍可能完成。调用方决定如何将信号原因转换为领域异常。 */
export function raceWithAbort<T>(
  promise: Promise<T>,
  signal: AbortSignal | undefined,
  abortReason: (signal: AbortSignal) => Error,
): Promise<T> {
  if (!signal) return promise;
  if (signal.aborted) {
    // 操作可能在创建 Promise 时同步触发取消，仍需接收其后续拒绝。
    void promise.then(undefined, () => undefined);
    return Promise.reject(abortReason(signal));
  }

  return new Promise<T>((resolve, reject) => {
    const onAbort = () => reject(abortReason(signal));
    signal.addEventListener("abort", onAbort, { once: true });
    promise.then(
      (value) => {
        signal.removeEventListener("abort", onAbort);
        resolve(value);
      },
      (error: unknown) => {
        signal.removeEventListener("abort", onAbort);
        reject(error);
      },
    );
  });
}
