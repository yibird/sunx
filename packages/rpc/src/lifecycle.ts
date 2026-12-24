import { RpcTimeoutError } from "./errors.ts";
import { isFunc } from "@sunxjs/core/internal";

/**
 * 把外部取消信号与超时合并到 `controller` 上，返回幂等清理函数。
 * 超时触发时以 `RpcTimeoutError` 作为中止原因，便于上层区分超时与主动取消。
 */
export function bindAbort(
  controller: AbortController,
  externalSignal: AbortSignal | undefined,
  timeout: number,
): () => void {
  const cleanups: Array<() => void> = [];
  if (externalSignal) {
    if (externalSignal.aborted) {
      controller.abort(externalSignal.reason);
    } else {
      const onAbort = () => controller.abort(externalSignal.reason);
      externalSignal.addEventListener("abort", onAbort, { once: true });
      cleanups.push(() => externalSignal.removeEventListener("abort", onAbort));
    }
  }
  if (timeout > 0) {
    const timer = setTimeout(() => {
      if (!controller.signal.aborted) {
        controller.abort(new RpcTimeoutError(timeout));
      }
    }, timeout);
    if (isFunc((timer as { unref?: () => void }).unref)) {
      (timer as { unref: () => void }).unref();
    }
    cleanups.push(() => clearTimeout(timer));
  }
  return () => {
    for (const fn of cleanups) fn();
  };
}

/** 登记在途调用/流；任务 settled 后自动从两个集合中移除。 */
export function trackActive(
  activeControllers: Set<AbortController>,
  activeWork: Set<Promise<unknown>>,
  controller: AbortController,
  work: Promise<unknown>,
): void {
  activeControllers.add(controller);
  activeWork.add(work);
  void work.then(
    () => {
      activeControllers.delete(controller);
      activeWork.delete(work);
    },
    () => {
      activeControllers.delete(controller);
      activeWork.delete(work);
    },
  );
}

/**
 * 中止所有在途控制器并等待在途任务收敛（受 `timeout` 保护）。
 * 生命周期状态迁移由调用方负责，这里只做共用的中止 + 等待。
 */
export async function drainActiveWork(args: {
  readonly activeControllers: Set<AbortController>;
  readonly activeWork: Set<Promise<unknown>>;
  readonly timeout: number;
  readonly reason: Error;
}): Promise<void> {
  for (const ac of args.activeControllers) {
    if (!ac.signal.aborted) ac.abort(args.reason);
  }
  if (args.activeWork.size === 0) return;

  const pending = Promise.allSettled([...args.activeWork]);
  if (args.timeout <= 0) {
    await pending;
    return;
  }

  let timer: ReturnType<typeof setTimeout> | undefined;
  try {
    await Promise.race([
      pending,
      new Promise<void>((resolve) => {
        timer = setTimeout(resolve, args.timeout);
        if (isFunc((timer as { unref?: () => void }).unref)) {
          (timer as { unref: () => void }).unref();
        }
      }),
    ]);
  } finally {
    if (timer !== undefined) clearTimeout(timer);
  }
}
