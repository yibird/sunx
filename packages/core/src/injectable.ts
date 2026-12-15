// @sunxjs/transform-ignore
import type { InjectionToken } from "./contracts.ts";
import { ProviderRegistrationError } from "./error.ts";
import { isConstructor, isToken } from "./token.ts";

export const NO_DECORATOR_DEPENDENCIES: readonly InjectionToken[] = Object.freeze([]);

/**
 * 在类上显式声明构造依赖，无需 Transform preload。
 *
 * 等价于 `static inject = [...]`，但提供装饰器形式。依赖按构造参数顺序传入；
 * 可选依赖仍应使用 Provider 的显式 `inject` 数组。
 */
export function Injectable(...dependencies: readonly InjectionToken[]) {
  for (let index = 0; index < dependencies.length; index++) {
    if (!Object.hasOwn(dependencies, index) || !isToken(dependencies[index])) {
      throw new ProviderRegistrationError(
        `@Injectable dependency at index ${index} is not a valid token.`,
      );
    }
  }
  const declared =
    dependencies.length === 0 ? NO_DECORATOR_DEPENDENCIES : Object.freeze(dependencies);

  return <T extends abstract new (...args: never[]) => object>(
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
