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
