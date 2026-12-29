import type { LogLevel } from "@sunxjs/core";
import {
  INTERNAL_DIRECT_WRITE,
  INTERNAL_DIRECT_WRITE_RAW,
  INTERNAL_TRANSPORT_EOL,
} from "../internal.ts";
import type { ActiveLogLevel } from "../levels.ts";
import type { CompiledSanitizer } from "../sanitize/index.ts";
import type {
  LogContextProvider,
  LogFilter,
  LogFormat,
  LoggerErrorHandler,
  LogSerializer,
  LogTransport,
} from "../types.ts";
import { isNonEmptyString } from "@sunxjs/core/internal";

/** 识别由本包创建的 `StructuredLogger` 的内部符号，供 `@sunxjs/logger/http` 无耦合读取 `readProviderContext()`。 */
export const STRUCTURED_LOGGER_BRAND = Symbol.for("sunx.logger.structured");
/** @internal 标记当前 `StructuredLogger` 是否配置了至少一个动态 `contextProvider`，使 `httpLogging` 在零 provider 时跳过调用开销。 */
export const HAS_CONTEXT_PROVIDERS_BRAND = Symbol.for("sunx.logger.hasContextProviders");

export const REBIND_METHODS = Symbol("sunx.logger.rebindMethods");

export function noop(): void {}

export type DirectWriteTransport = LogTransport & {
  [INTERNAL_DIRECT_WRITE](formatted: string, level: ActiveLogLevel): void | Promise<void>;
};

export type DirectWriteRawTransport = DirectWriteTransport & {
  [INTERNAL_DIRECT_WRITE_RAW](lineWithEol: string, level: ActiveLogLevel): void | Promise<void>;
  [INTERNAL_TRANSPORT_EOL]: string;
};

export interface Rebindable {
  [REBIND_METHODS]: () => void;
}

interface InstanceCleanupToken {
  readonly instances: Set<WeakRef<Rebindable>>;
  readonly ref: WeakRef<Rebindable>;
}

const INSTANCE_FINALIZER =
  typeof FinalizationRegistry === "function"
    ? new FinalizationRegistry<InstanceCleanupToken>((held) => {
        held.instances.delete(held.ref);
      })
    : undefined;

const PRUNE_STRIDE = 64;
const PRUNE_BUDGET = 32;

export interface RootLoggerState {
  level: LogLevel;
  version: number;
  readonly instances: Set<WeakRef<Rebindable>>;
  addsSincePrune: number;
  pruneIter: SetIterator<WeakRef<Rebindable>> | undefined;
  readonly packageLevels: Map<string, LogLevel>;
  readonly base: Readonly<Record<string, unknown>>;
  readonly hasBase: boolean;
  readonly defaultFormat: LogFormat;
  readonly transports: readonly LogTransport[];
  readonly minTransportWeight: number;
  readonly contextProviders: readonly LogContextProvider[];
  readonly useAsyncContext: boolean;
  readonly serializers: ReadonlyMap<string, LogSerializer>;
  readonly errorSerializer: LogSerializer;
  readonly filters: readonly LogFilter[];
  readonly sanitizer: CompiledSanitizer;
  readonly timestamp: () => string;
  readonly onError: LoggerErrorHandler | undefined;
  closed: boolean;
  closing: Promise<void> | undefined;
}

export function registerRebindable(state: RootLoggerState, target: Rebindable): void {
  if (state.closed) return;
  const ref = new WeakRef(target);
  state.instances.add(ref);
  if (INSTANCE_FINALIZER !== undefined) {
    INSTANCE_FINALIZER.register(target, { instances: state.instances, ref });
    return;
  }

  // Fallback for environments without FinalizationRegistry: bounded incremental pruning.
  state.addsSincePrune++;
  if (state.addsSincePrune >= PRUNE_STRIDE) {
    state.addsSincePrune = 0;
    if (state.instances.size >= PRUNE_STRIDE) {
      let iter = state.pruneIter;
      if (iter === undefined) {
        iter = state.instances.values();
        state.pruneIter = iter;
      }
      for (let i = 0; i < PRUNE_BUDGET; i++) {
        const step = iter.next();
        if (step.done) {
          state.pruneIter = undefined;
          break;
        }
        if (step.value.deref() === undefined) {
          state.instances.delete(step.value);
        }
      }
    } else {
      state.pruneIter = undefined;
    }
  }
}

export function rebindAll(state: RootLoggerState): void {
  for (const ref of state.instances) {
    const inst = ref.deref();
    if (inst === undefined) {
      state.instances.delete(ref);
      continue;
    }
    inst[REBIND_METHODS]();
  }
  state.pruneIter = undefined;
  state.addsSincePrune = 0;
}

export function nonEmptyString(value: unknown): string | undefined {
  return isNonEmptyString(value) ? value : undefined;
}

export function reportInternalError(state: RootLoggerState, error: unknown, source: string): void {
  if (!state.onError) return;
  try {
    state.onError(error, source);
  } catch {
    // 内部错误处理器抛错必须彻底隔离，绝不影响业务主链路。
  }
}
