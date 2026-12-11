import type { JobContext, QueueInterceptor } from "./contracts.ts";

/** 每次投递只有一个下游执行；即便拦截器没有等待 next()，也必须等任务真正完成才能确认。 */
export function executeJob(
  interceptors: readonly QueueInterceptor[],
  job: JobContext<unknown>,
  invoke: () => Promise<void>,
  onError: (phase: string, cause: unknown) => void,
): Promise<void> {
  const dispatch = async (index: number): Promise<void> => {
    const interceptor = interceptors[index];
    if (!interceptor) return invoke();
    let downstream: Promise<void> | undefined;
    const next = (): Promise<void> => {
      if (!downstream) {
        downstream = dispatch(index + 1);
        void downstream.catch(() => undefined);
      }
      return downstream;
    };
    try {
      await interceptor.wrapExecution!(job, next);
    } catch (error) {
      if (!downstream) {
        onError("before calling next()", error);
        return next();
      }
      // 业务失败优先于拦截器自身的拒绝。
      await downstream;
      onError("after calling next()", error);
      return;
    }
    await downstream;
  };
  return dispatch(0);
}
