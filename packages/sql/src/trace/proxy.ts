import { SQL } from "bun";
import { bindSqlHandle } from "../handles.ts";
import type { SqlOperationOutcome } from "./types.ts";
import {
  emitSqlObservation,
  extractCommand,
  extractRowCount,
  isCancelledError,
  type TraceRuntime,
  buildObservation,
} from "./observation.ts";

function isTemplateStringsArray(value: unknown): value is TemplateStringsArray {
  return Array.isArray(value) && "raw" in value && Array.isArray((value as { raw: unknown }).raw);
}

function wrapQuery<T>(
  query: SQL.Query<T>,
  runtime: TraceRuntime,
  operation: "query" | "unsafe" | "file",
  statement: string,
): SQL.Query<T> {
  let startedAt: number | undefined;
  let settled = false;
  let wasCancelled = false;
  let observedPromise: Promise<T & SQL.ResultMetadata> | undefined;

  const ensureStarted = (): number => {
    if (startedAt === undefined) {
      startedAt = performance.now();
    }
    return startedAt;
  };

  const finishOk = (value: T & SQL.ResultMetadata): void => {
    if (settled) return;
    settled = true;
    const t0 = ensureStarted();
    emitSqlObservation(
      runtime.observers,
      buildObservation(runtime, operation, "ok", t0, {
        statement,
        command: extractCommand(operation === "file" ? undefined : statement, value),
        rowCount: extractRowCount(value),
      }),
    );
  };

  const finishError = (error: unknown): void => {
    if (settled) return;
    settled = true;
    const t0 = ensureStarted();
    const outcome: SqlOperationOutcome = isCancelledError(error, wasCancelled)
      ? "cancelled"
      : "error";
    emitSqlObservation(
      runtime.observers,
      buildObservation(runtime, operation, outcome, t0, {
        statement,
        command: extractCommand(operation === "file" ? undefined : statement),
        error,
      }),
    );
  };

  const ensureObservedPromise = (): Promise<T & SQL.ResultMetadata> => {
    if (observedPromise === undefined) {
      ensureStarted();
      observedPromise = query.then(
        (value) => {
          finishOk(value);
          return value;
        },
        (error: unknown) => {
          finishError(error);
          throw error;
        },
      );
    }
    return observedPromise;
  };

  const proxy = new Proxy(query, {
    get(target, prop, _receiver) {
      if (prop === "then") {
        return (
          onFulfilled?: ((value: T & SQL.ResultMetadata) => unknown) | null,
          onRejected?: ((reason: unknown) => unknown) | null,
        ) => ensureObservedPromise().then(onFulfilled, onRejected);
      }
      if (prop === "catch") {
        return (onRejected?: ((reason: unknown) => unknown) | null) =>
          ensureObservedPromise().catch(onRejected);
      }
      if (prop === "finally") {
        return (onFinally?: (() => void) | null) => ensureObservedPromise().finally(onFinally);
      }
      if (prop === "execute") {
        return () => {
          ensureStarted();
          target.execute();
          ensureObservedPromise().catch(() => {});
          return proxy;
        };
      }
      if (prop === "cancel") {
        return () => {
          wasCancelled = true;
          target.cancel();
          return proxy;
        };
      }
      if (prop === "simple" || prop === "raw" || prop === "values") {
        return () => {
          (target[prop] as () => SQL.Query<T>).call(target);
          return proxy;
        };
      }
      if (prop === "readable" || prop === "writable") {
        return () => {
          ensureStarted();
          const stream = (target[prop] as () => unknown).call(target);
          ensureObservedPromise().catch(() => {});
          return stream;
        };
      }
      const value = Reflect.get(target, prop, target);
      return typeof value === "function" ? value.bind(target) : value;
    },
  });

  return proxy;
}

export function wrapClient<T extends SQL>(client: T, runtime: TraceRuntime): T {
  const wrapScopedCallback = (
    operation: "transaction" | "distributed" | "savepoint",
    rawMethod: (...args: unknown[]) => Promise<unknown>,
    args: unknown[],
  ): Promise<unknown> => {
    const fnIndex = typeof args[0] === "function" ? 0 : typeof args[1] === "function" ? 1 : -1;
    if (fnIndex === -1) {
      return Reflect.apply(rawMethod, client, args) as Promise<unknown>;
    }
    if (runtime.observers.length === 0) {
      return Reflect.apply(rawMethod, client, args) as Promise<unknown>;
    }
    const userFn = args[fnIndex] as (scoped: SQL) => unknown;
    const nextArgs = args.slice();
    nextArgs[fnIndex] = (scopedClient: SQL) => userFn(wrapClient(scopedClient, runtime));
    const startedAt = performance.now();
    return Promise.resolve()
      .then(() => Reflect.apply(rawMethod, client, nextArgs))
      .then(
        (result) => {
          emitSqlObservation(
            runtime.observers,
            buildObservation(runtime, operation, "ok", startedAt),
          );
          return result;
        },
        (error: unknown) => {
          emitSqlObservation(
            runtime.observers,
            buildObservation(runtime, operation, "error", startedAt, { error }),
          );
          throw error;
        },
      );
  };

  const proxy = new Proxy(client, {
    apply(target, _thisArg, args) {
      if (!isTemplateStringsArray(args[0]) || runtime.observers.length === 0) {
        // 辅助参数或无观测器时零额外开销直通原生 Bun.SQL。
        return Reflect.apply(target as (...a: unknown[]) => unknown, target, args);
      }
      // 直接从模板静态片段拼装骨架，绝不读取或序列化绑定参数值
      const skeleton = args[0].join("?");
      const sanitized = runtime.sanitize(skeleton);
      const query = Reflect.apply(target as (...a: unknown[]) => SQL.Query<unknown>, target, args);
      return wrapQuery(query, runtime, "query", sanitized);
    },
    get(target, prop, _receiver) {
      if (prop === "unsafe") {
        return (text: string, values?: unknown[] | Record<string, unknown>) => {
          const query = target.unsafe(text, values);
          if (runtime.observers.length === 0) return query;
          const sanitized = runtime.sanitize(String(text));
          return wrapQuery(query, runtime, "unsafe", sanitized);
        };
      }
      if (prop === "file") {
        return (filename: string, values?: unknown[] | Record<string, unknown>) => {
          const query = target.file(filename, values);
          if (runtime.observers.length === 0) return query;
          return wrapQuery(query, runtime, "file", String(filename));
        };
      }
      if (prop === "begin" || prop === "transaction") {
        const rawMethod = Reflect.get(target, prop, target) as (
          ...a: unknown[]
        ) => Promise<unknown>;
        return (...args: unknown[]) => wrapScopedCallback("transaction", rawMethod, args);
      }
      if (prop === "beginDistributed" || prop === "distributed") {
        const rawMethod = Reflect.get(target, prop, target) as (
          ...a: unknown[]
        ) => Promise<unknown>;
        return (...args: unknown[]) => wrapScopedCallback("distributed", rawMethod, args);
      }
      if (prop === "savepoint") {
        const rawMethod = Reflect.get(target, prop, target) as (
          ...a: unknown[]
        ) => Promise<unknown>;
        return (...args: unknown[]) => wrapScopedCallback("savepoint", rawMethod, args);
      }
      if (prop === "reserve") {
        return async (options?: { signal?: AbortSignal }) => {
          const reserved = await target.reserve(options);
          return runtime.observers.length === 0 ? reserved : wrapClient(reserved, runtime);
        };
      }
      if (prop === "connect") {
        return async () => {
          if (runtime.observers.length === 0) {
            const connected = await target.connect();
            return connected === target ? proxy : connected;
          }
          const startedAt = performance.now();
          try {
            const connected = await target.connect();
            emitSqlObservation(
              runtime.observers,
              buildObservation(runtime, "connect", "ok", startedAt),
            );
            return connected === target ? proxy : wrapClient(connected, runtime);
          } catch (error) {
            emitSqlObservation(
              runtime.observers,
              buildObservation(runtime, "connect", "error", startedAt, { error }),
            );
            throw error;
          }
        };
      }
      if (prop === "close" || prop === "end") {
        return async (options?: { timeout?: number }) => {
          if (runtime.observers.length === 0) {
            await target.close(options);
            return;
          }
          const startedAt = performance.now();
          try {
            await target.close(options);
            emitSqlObservation(
              runtime.observers,
              buildObservation(runtime, "close", "ok", startedAt),
            );
          } catch (error) {
            emitSqlObservation(
              runtime.observers,
              buildObservation(runtime, "close", "error", startedAt, { error }),
            );
            throw error;
          }
        };
      }

      const value = Reflect.get(target, prop, target);
      return typeof value === "function" ? value.bind(target) : value;
    },
  });

  return bindSqlHandle(proxy, client);
}
