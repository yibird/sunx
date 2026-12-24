import type { InjectionToken, ProviderMocker } from "@sunxjs/core";
import { isFunc, isMap, isSymbol } from "@sunxjs/core/internal";

/** 单次 Spy 函数调用记录。 */
export interface MockCall<
  TArgs extends readonly unknown[] = readonly unknown[],
  TResult = unknown,
> {
  readonly args: TArgs;
  readonly result?: TResult;
  readonly error?: unknown;
}

/** 轻量零依赖 Spy 函数（与 `bun:test` 或任何测试运行器解耦）。 */
export interface SpyFn<TArgs extends readonly unknown[] = any[], TResult = any> {
  (...args: TArgs): TResult;
  readonly calls: readonly MockCall<TArgs, TResult>[];
  readonly callCount: number;
  readonly lastArgs: TArgs | undefined;
  mockReturnValue(value: TResult): SpyFn<TArgs, TResult>;
  mockResolvedValue(value: Awaited<TResult>): SpyFn<TArgs, TResult>;
  mockRejectedValue(error: unknown): SpyFn<TArgs, TResult>;
  mockImplementation(fn: (...args: TArgs) => TResult): SpyFn<TArgs, TResult>;
  mockReset(): SpyFn<TArgs, TResult>;
}

/** 创建记录调用参数、返回值与异常的 Spy 函数。 */
export function createSpy<TArgs extends readonly unknown[] = any[], TResult = any>(
  implementation?: (...args: TArgs) => TResult,
): SpyFn<TArgs, TResult> {
  let impl = implementation;
  const calls: MockCall<TArgs, TResult>[] = [];

  const fn = ((...args: TArgs): TResult => {
    if (!impl) {
      calls.push({ args, result: undefined });
      return undefined as TResult;
    }
    try {
      const result = impl(...args);
      calls.push({ args, result });
      return result;
    } catch (error) {
      calls.push({ args, error });
      throw error;
    }
  }) as SpyFn<TArgs, TResult>;

  Object.defineProperty(fn, "calls", { get: () => calls, enumerable: true });
  Object.defineProperty(fn, "callCount", { get: () => calls.length, enumerable: true });
  Object.defineProperty(fn, "lastArgs", {
    get: () => (calls.length > 0 ? calls[calls.length - 1]!.args : undefined),
    enumerable: true,
  });

  fn.mockReturnValue = (value: TResult) => {
    impl = () => value;
    return fn;
  };
  fn.mockResolvedValue = (value: Awaited<TResult>) => {
    impl = (() => Promise.resolve(value)) as unknown as (...args: TArgs) => TResult;
    return fn;
  };
  fn.mockRejectedValue = (error: unknown) => {
    impl = (() => Promise.reject(error)) as unknown as (...args: TArgs) => TResult;
    return fn;
  };
  fn.mockImplementation = (next: (...args: TArgs) => TResult) => {
    impl = next;
    return fn;
  };
  fn.mockReset = () => {
    calls.length = 0;
    impl = implementation;
    return fn;
  };

  return fn;
}

/** 保留属性与生命周期钩子：避免自动 Mock 被误判为 Thenable、容器生命周期目标或 `bun:test` 匹配器。 */
const RESERVED_AUTO_MOCK_PROPS = new Set<string>([
  "then",
  "catch",
  "finally",
  "onModuleInit",
  "onApplicationBootstrap",
  "onApplicationReady",
  "onApplicationShutdown",
  "onModuleDestroy",
  "dispose",
  "toJSON",
  "asymmetricMatch",
  "nodeType",
  "$$typeof",
  "inspect",
  "toPrimitive",
  "_isMockFunction",
  "sample",
  "prototype",
]);

/** 转发给底层普通对象的原型属性，防止 `String(mock)` / `bun:test` 打印或构造检查被 Spy 破坏。 */
const OBJECT_PROTO_PROPS = new Set<string>([
  "toString",
  "valueOf",
  "constructor",
  "hasOwnProperty",
  "isPrototypeOf",
  "propertyIsEnumerable",
  "toLocaleString",
  "__proto__",
]);

/**
 * 创建懒生成的自动 Mock 对象：
 * - 显式传入的 `overrides` 字段原样返回；
 * - Symbol 及保留/生命周期/匹配器属性返回 `undefined`；
 * - 基础 `Object.prototype` 属性转发给底层对象；
 * - 其余属性自动生成并缓存 `createSpy()`。
 */
export function createAutoMock<T extends object = Record<PropertyKey, SpyFn>>(
  overrides?: Partial<T>,
): T {
  const spies = new Map<PropertyKey, SpyFn>();
  const target: Record<PropertyKey, unknown> = overrides ? { ...overrides } : {};

  return new Proxy(target, {
    get(obj, prop, receiver) {
      if (Object.hasOwn(obj, prop)) {
        return obj[prop];
      }
      if (isSymbol(prop) || RESERVED_AUTO_MOCK_PROPS.has(prop)) {
        return undefined;
      }
      if (OBJECT_PROTO_PROPS.has(prop)) {
        return Reflect.get(obj, prop, receiver);
      }
      let spy = spies.get(prop);
      if (!spy) {
        spy = createSpy();
        spies.set(prop, spy);
      }
      return spy;
    },
    has(obj, prop) {
      if (Object.hasOwn(obj, prop)) return true;
      if (isSymbol(prop) || RESERVED_AUTO_MOCK_PROPS.has(prop)) return false;
      if (OBJECT_PROTO_PROPS.has(prop)) return Reflect.has(obj, prop);
      return spies.has(prop);
    },
  }) as T;
}

/**
 * 创建兜底 `ProviderMocker`：优先使用自定义 `custom`（函数或 Token Map），未命中时返回 `createAutoMock()`。
 */
export function createAutoMocker(
  custom?: ProviderMocker | ReadonlyMap<InjectionToken, unknown>,
): ProviderMocker {
  return (token: InjectionToken): unknown => {
    if (isMap(custom)) {
      if (custom.has(token)) return custom.get(token);
      return createAutoMock();
    }
    if (isFunc(custom)) {
      const provided = custom(token);
      if (provided !== undefined) return provided;
    }
    return createAutoMock();
  };
}
