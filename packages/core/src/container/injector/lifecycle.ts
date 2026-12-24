// @sunxjs/transform-ignore
import { reportDiagnostic, type DiagnosticSink } from "../../diagnostics.ts";
import { LifecycleError } from "../../error.ts";
import { findDisposer, type HookName } from "./slots.ts";
import { isFunc } from "../../internal/is.ts";

/** 调用单个生命周期钩子并统一包装异常与诊断事件。 */
export async function invokeLifecycleHook(
  hook: HookName,
  instance: object,
  provider: string,
  diagnostics: DiagnosticSink | undefined,
): Promise<void> {
  const candidate = (instance as Record<string, unknown>)[hook];
  if (!isFunc(candidate)) return;
  try {
    await (candidate as () => unknown).call(instance);
  } catch (cause) {
    if (diagnostics) {
      reportDiagnostic(diagnostics, {
        type: "lifecycle.hook.failed",
        hook,
        provider,
        error: cause,
      });
    }
    throw new LifecycleError(hook, provider, cause);
  }
}

/** 幂等释放单个受管实例（`WeakSet` 防重复释放），并将错误汇总到 `errors`。 */
export async function disposeOwnedInstance(
  instance: object,
  provider: string,
  disposed: WeakSet<object>,
  diagnostics: DiagnosticSink | undefined,
  errors: unknown[],
): Promise<void> {
  const dispose = findDisposer(instance);
  if (dispose === undefined || disposed.has(instance)) return;
  disposed.add(instance);
  if (diagnostics) {
    reportDiagnostic(diagnostics, { type: "provider.instance.disposed", provider });
  }
  try {
    await dispose.call(instance);
  } catch (cause) {
    if (diagnostics) {
      reportDiagnostic(diagnostics, {
        type: "lifecycle.hook.failed",
        hook: "dispose",
        provider,
        error: cause,
      });
    }
    errors.push(new LifecycleError("dispose", provider, cause));
  }
}
