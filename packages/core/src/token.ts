// @sunxjs/transform-ignore
import type { Constructor, InjectionToken, OptionalDependency, TypedToken } from "./contracts.ts";
import { isFunc, isObject, isString, isSymbol } from "./internal/is.ts";

const VALID_CONSTRUCTORS = new WeakSet<Function>();
const INVALID_CONSTRUCTORS = new WeakSet<Function>();

/** 创建带类型信息的唯一 Symbol。描述仅用于诊断；相同描述的两次调用不是同一个 Token。 */
export function createToken<T = unknown>(description: string): TypedToken<T> {
  return Symbol(description) as TypedToken<T>;
}

/**
 * 检查值是否可作为类构造器调用（即具备 `[[Construct]]` 内部方法）。
 * 通过 `Reflect.construct(Object, [], value)` 只校验 `newTarget` 合法性，不会执行用户构造函数体；
 * 结果使用 WeakSet 缓存，避免重复检查产生反射开销。
 */
export function isConstructor(value: unknown): value is Constructor {
  if (!isFunc(value)) return false;
  if (VALID_CONSTRUCTORS.has(value)) return true;
  if (INVALID_CONSTRUCTORS.has(value)) return false;
  // 箭头函数与对象方法没有 prototype；类、普通函数和 bind 后的构造器再走 Reflect.construct 兜底判断。
  if (value.prototype === undefined && !value.name.startsWith("bound ")) {
    INVALID_CONSTRUCTORS.add(value);
    return false;
  }
  try {
    Reflect.construct(Object, [], value);
    VALID_CONSTRUCTORS.add(value);
    return true;
  } catch {
    INVALID_CONSTRUCTORS.add(value);
    return false;
  }
}

/** 判断值是否为合法的 DI Token（字符串、Symbol 或可构造的类）。 */
export function isToken(value: unknown): value is InjectionToken {
  return isString(value) || isSymbol(value) || isConstructor(value);
}

/** 判断值是否为显式可选依赖 `{ token, optional: true }`。 */
export function isOptionalDependency(value: unknown): value is OptionalDependency {
  return (
    isObject(value) &&
    "optional" in value &&
    value.optional === true &&
    "token" in value &&
    isToken(value.token)
  );
}

export { formatTokenName as getTokenName } from "./internal/token.ts";
