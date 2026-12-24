// @sunxjs/transform-ignore
import type { InjectionToken, ModuleInput } from "../contracts.ts";
import { isFunc, isString, isSymbol } from "./is.ts";

/** 集成包只检查 Token 形态，是否可构造由 Core 注册阶段校验。 */
export function isTokenLike(value: unknown): value is string | symbol | Function {
  return isFunc(value) || isString(value) || isSymbol(value);
}

/** 各包对匿名类与空 Symbol 描述有不同的诊断约定。 */
export function formatTokenName(
  token: InjectionToken,
  options?: { readonly anonymousClass?: string; readonly preserveEmptyDescription?: boolean },
): string {
  if (isFunc(token)) return token.name || (options?.anonymousClass ?? "<anonymous class>");
  if (isSymbol(token)) {
    const description = token.description;
    return description !== undefined && (description !== "" || options?.preserveEmptyDescription)
      ? description
      : token.toString();
  }
  return token;
}

/** 从模块类、模块定义或动态模块包装中读取诊断名称。 */
export function moduleLabel(input: ModuleInput | undefined): string {
  if (isFunc(input)) return input.name || "<anonymous>";
  if (input && typeof input === "object") {
    const name = input.name;
    if (isString(name) && name) return name;
    const base = (input as { readonly module?: ModuleInput }).module;
    if (base !== undefined) return moduleLabel(base);
  }
  return "<anonymous>";
}
