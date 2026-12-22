// @sunxjs/transform-ignore
import type { CompiledProvider } from "../../module/graph.ts";
import type { ScopeKind } from "../../scope.ts";

export type HookName =
  | "onModuleInit"
  | "onApplicationBootstrap"
  | "onApplicationReady"
  | "onApplicationShutdown"
  | "onModuleDestroy";

export interface OwnedInstance {
  readonly instance: object;
  readonly provider: string;
}

export interface HookTarget {
  readonly instance: object;
  readonly name: string;
}

export const CREATING = 0;
export const READY = 1;

/** 一个缓存边界内的实例槽。三个字段始终存在，保持单态形状便于 JIT。 */
export interface InstanceEntry {
  state: typeof CREATING | typeof READY;
  value: unknown;
  promise: Promise<unknown> | undefined;
}

export class InstanceSlot implements InstanceEntry {
  state: typeof CREATING | typeof READY;
  value: unknown;
  promise: Promise<unknown> | undefined;

  constructor(
    state: typeof CREATING | typeof READY,
    value: unknown,
    promise: Promise<unknown> | undefined,
  ) {
    this.state = state;
    this.value = value;
    this.promise = promise;
  }
}

export function readyEntry(value: unknown, promise?: Promise<unknown>): InstanceEntry {
  return new InstanceSlot(READY, value, promise);
}

export function creatingEntry(): InstanceEntry {
  return new InstanceSlot(CREATING, undefined, undefined);
}

export interface InstanceBucket {
  readonly entries: Map<CompiledProvider, InstanceEntry>;
  /** 仅记录实现了释放方法的受管实例，避免高频无状态 Transient 造成内存无限增长。 */
  readonly owned: OwnedInstance[];
  /** 正在进行中的异步创建 Promise 集合；按需懒创建以减少纯同步作用域的堆分配。 */
  pending: Set<Promise<unknown>> | undefined;
}

export interface RuntimeScope extends InstanceBucket {
  readonly id: number;
  readonly kind: ScopeKind;
  dispose(): Promise<void>;
}

export const NOT_READY = Symbol("sunx:not-ready");
/** 零依赖 Provider 共享的只读空参数数组，避免热路径反复分配 `new Array(0)`。 */
export const EMPTY_ARGS: unknown[] = [];
export const RESOLVED_VOID: Promise<void> = Promise.resolve();

export function resolveStrategy(provider: CompiledProvider): CompiledProvider["strategy"] {
  let current = provider;
  while (current.strategy === "alias") {
    const next = current.dependencies[0];
    if (!next) break;
    current = next;
  }
  return current.strategy;
}

export function isObject(value: unknown): value is object {
  return value !== null && (typeof value === "object" || typeof value === "function");
}

export function isPromiseLike(value: unknown): value is PromiseLike<unknown> {
  return (
    value !== null &&
    (typeof value === "object" || typeof value === "function") &&
    typeof (value as { then?: unknown }).then === "function"
  );
}

export type TeardownHook = () => unknown;

/**
 * 读取实例的释放方法；优先级：`dispose()` > `[Symbol.asyncDispose]()` > `[Symbol.dispose]()`。
 * 同一实例仅执行最高优先级的一个，避免重复释放。
 */
export function findDisposer(instance: object): TeardownHook | undefined {
  const candidate = instance as {
    dispose?: unknown;
    [Symbol.asyncDispose]?: unknown;
    [Symbol.dispose]?: unknown;
  };
  if (typeof candidate.dispose === "function") return candidate.dispose as TeardownHook;
  if (typeof candidate[Symbol.asyncDispose] === "function")
    return candidate[Symbol.asyncDispose] as TeardownHook;
  if (typeof candidate[Symbol.dispose] === "function")
    return candidate[Symbol.dispose] as TeardownHook;
  return undefined;
}

export function addPending(bucket: InstanceBucket, promise: Promise<unknown>): void {
  (bucket.pending ??= new Set()).add(promise);
}

export function deletePending(bucket: InstanceBucket, promise: Promise<unknown>): void {
  bucket.pending?.delete(promise);
}
