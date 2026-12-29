// @sunxjs/transform-ignore
import type { ProviderDependency, ResolvedDependencies } from "./contracts.ts";
import { ProviderRegistrationError } from "./error.ts";
import { isConstructor, isOptionalDependency, isToken } from "./token.ts";

const EMPTY_DECORATOR_DEPENDENCIES = Symbol.for("sunx:empty-decorator-inject");

const emptyDecoratorDependencies: ProviderDependency[] = [];
Object.defineProperty(emptyDecoratorDependencies, EMPTY_DECORATOR_DEPENDENCIES, {
  value: true,
  enumerable: false,
  configurable: false,
  writable: false,
});

export const NO_DECORATOR_DEPENDENCIES: readonly ProviderDependency[] = Object.freeze(
  emptyDecoratorDependencies,
);

/** 跨实例识别 `@Injectable()` 无参装饰器生成的空依赖标记，区分用户手写的 `static inject = []`。 */
export function isEmptyDecoratorDependencies(value: unknown): boolean {
  return (
    value === NO_DECORATOR_DEPENDENCIES ||
    (Array.isArray(value) &&
      value.length === 0 &&
      (value as unknown as Record<symbol, unknown>)[EMPTY_DECORATOR_DEPENDENCIES] === true)
  );
}

/**
 * 在类上显式声明构造依赖，无需 Transform preload。
 *
 * 等价于 `static inject = [...]`，但提供装饰器形式。依赖按构造参数顺序传入，
 * 同时支持普通 Token 与 `{ token, optional: true }` 可选依赖，并在编译期校验构造函数参数类型。
 */
export function Injectable(): <T extends abstract new (...args: any[]) => object>(
  target: T,
  context?: ClassDecoratorContext,
) => T;
export function Injectable<const D extends readonly [ProviderDependency, ...ProviderDependency[]]>(
  ...dependencies: D
): <T extends abstract new (...args: ResolvedDependencies<D>) => object>(
  target: T,
  context?: ClassDecoratorContext,
) => T;
export function Injectable(...dependencies: readonly ProviderDependency[]) {
  for (let index = 0; index < dependencies.length; index++) {
    const dep = dependencies[index];
    if (!Object.hasOwn(dependencies, index) || (!isToken(dep) && !isOptionalDependency(dep))) {
      throw new ProviderRegistrationError(
        `@Injectable dependency at index ${index} is not a valid token.`,
      );
    }
  }
  const declared =
    dependencies.length === 0 ? NO_DECORATOR_DEPENDENCIES : Object.freeze(dependencies);

  return <T extends abstract new (...args: any[]) => object>(
    target: T,
    context?: ClassDecoratorContext,
  ): T => {
    if ((context !== undefined && context.kind !== "class") || !isConstructor(target)) {
      throw new ProviderRegistrationError("@Injectable can only decorate a class.");
    }
    try {
      Object.defineProperty(target, "inject", {
        value: declared,
        configurable: true,
        enumerable: false,
        writable: false,
      });
    } catch (cause) {
      throw new ProviderRegistrationError(
        `@Injectable cannot assign static "inject" on class "${target.name || "<anonymous class>"}"; declare it manually with the same value.`,
        { cause },
      );
    }
    return target;
  };
}
