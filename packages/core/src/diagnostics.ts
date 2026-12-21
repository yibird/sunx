// @sunxjs/transform-ignore
import type { ProviderScope } from "./contracts.ts";
import type { ApplicationState } from "./application.ts";

/** 结构化的启动与运行时诊断事件。Core 不内置日志；由上层 Logger 模块订阅或转发。 */
export type DiagnosticEvent =
  | {
      readonly type: "application.state.changed";
      readonly from: ApplicationState;
      readonly to: ApplicationState;
    }
  | { readonly type: "module.compiled"; readonly module: string }
  | { readonly type: "provider.instance.created"; readonly provider: string }
  | { readonly type: "provider.instance.disposed"; readonly provider: string }
  | {
      readonly type: "lifecycle.hook.failed";
      readonly hook: string;
      readonly provider: string | undefined;
      readonly error: unknown;
    };

/** 诊断回调不得抛错影响容器；Core 会隔离回调异常。 */
export type DiagnosticSink = (event: DiagnosticEvent) => void;

/** 内部出口：诊断通道失败绝不影响启动或解析。 */
export function reportDiagnostic(sink: DiagnosticSink | undefined, event: DiagnosticEvent): void {
  if (!sink) return;
  try {
    sink(event);
  } catch {
    // 诊断是旁路能力，不改变运行结果。
  }
}

export interface ModuleNode {
  readonly name: string;
  readonly imports: readonly string[];
  readonly global?: boolean;
}

export interface ProviderNode {
  readonly token: string;
  readonly module: string;
  readonly scope: ProviderScope;
  readonly kind: "class" | "value" | "factory" | "alias";
}

export interface DependencyEdge {
  readonly from: string;
  readonly to: string;
}

/** 供 CLI / DevTools 使用的只读依赖图快照。 */
export interface DependencyGraphSnapshot {
  readonly modules: readonly ModuleNode[];
  readonly providers: readonly ProviderNode[];
  readonly edges: readonly DependencyEdge[];
}
