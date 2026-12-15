// @sunxjs/transform-ignore
import type { Constructor, InjectionToken, TypedToken } from "./contracts.ts";

/** 创建带类型信息的唯一 Symbol。描述仅用于诊断；相同描述的两次调用不是同一个 Token。 */
export function createToken<T = unknown>(description: string): TypedToken<T> {
  return Symbol(description) as TypedToken<T>;
}

/**
 * 检查值是否可作为类构造器调用（即具备 `[[Construct]]` 内部方法）。
 * 通过 `Reflect.construct(Object, [], value)` 只校验 `newTarget` 合法性，不会执行用户构造函数体。
 */
export function isConstructor(value: unknown): value is Constructor {
  if (typeof value !== "function") return false;
  // 箭头函数与对象方法没有 prototype；类、普通函数和 bind 后的构造器再走 Reflect.construct 兜底判断。
  if (value.prototype === undefined && !value.name.startsWith("bound ")) return false;
  try {
    Reflect.construct(Object, [], value);
    return true;
  } catch {
    return false;
  }
}

/** 判断值是否为合法的 DI Token（字符串、Symbol 或可构造的类）。 */
export function isToken(value: unknown): value is InjectionToken {
  return typeof value === "string" || typeof value === "symbol" || isConstructor(value);
}

/** 返回用于错误信息与诊断事件的可读 Token 名称。 */
export function getTokenName(token: InjectionToken): string {
  if (typeof token === "function") return token.name || "<anonymous class>";
  if (typeof token === "symbol") return token.description || token.toString();
  return token;
}
