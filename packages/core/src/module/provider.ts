// @sunxjs/transform-ignore
import type { Provider, ProviderDependency } from "../contracts.ts";
import { ProviderRegistrationError } from "../error.ts";
import { getTokenName, isConstructor, isOptionalDependency, isToken } from "../token.ts";
import { requiredConstructorArity } from "../container/constructor.ts";
import type { CompiledInput } from "./graph.ts";
import { isArray, isBoolean, isFunc } from "../internal/is.ts";

function isDependencyInput(value: unknown): value is ProviderDependency {
  return isToken(value) || isOptionalDependency(value);
}

export function toCompiledInput(input: ProviderDependency): CompiledInput {
  return isToken(input)
    ? { token: input, optional: false }
    : { token: input.token, optional: true };
}

/** 校验单条 Provider 定义的结构、字段组合以及 `inject` 数量下界；编译期快速失败。 */
export function validateProvider(p: Provider, moduleName: string): void {
  const fail = (detail: string): never => {
    throw new ProviderRegistrationError(`Invalid provider in module "${moduleName}": ${detail}.`);
  };
  if (!p || typeof p !== "object" || !isToken(p.provide))
    fail("expected a class, string or symbol token");
  // 直接计数四个 recipe 字段，避免为每个 Provider 分配临时数组。
  const hasClass = Object.hasOwn(p, "useClass");
  const hasFactory = Object.hasOwn(p, "useFactory");
  const hasAlias = Object.hasOwn(p, "useAlias");
  const hasValue = Object.hasOwn(p, "useValue");
  if ((hasClass ? 1 : 0) + (hasFactory ? 1 : 0) + (hasAlias ? 1 : 0) + (hasValue ? 1 : 0) !== 1) {
    fail("specify exactly one provider kind");
  }
  if (
    "scope" in p &&
    p.scope !== undefined &&
    p.scope !== "singleton" &&
    p.scope !== "scoped" &&
    p.scope !== "transient"
  ) {
    fail("scope must be singleton, scoped or transient");
  }
  if ((hasValue || hasAlias) && "scope" in p && p.scope !== undefined) {
    fail("scope is only supported on class and factory providers");
  }
  if ("eager" in p && p.eager !== undefined) {
    if (!isBoolean(p.eager)) fail("eager must be a boolean");
    if (!hasClass && !hasFactory) fail("eager is only supported on class and factory providers");
    if ("scope" in p && p.scope !== undefined && p.scope !== "singleton")
      fail("eager is only supported on singleton providers");
  }
  if ("inject" in p && p.inject !== undefined) {
    if (!hasClass && !hasFactory) fail("inject is only supported on class and factory providers");
    if (!isArray(p.inject)) fail("inject must contain only tokens or optional dependencies");
    // 按索引检查 `Object.hasOwn`，拒绝稀疏数组空洞且不分配临时副本。
    for (let i = 0; i < p.inject.length; i++) {
      if (!Object.hasOwn(p.inject, i) || !isDependencyInput(p.inject[i])) {
        fail("inject must contain only tokens or optional dependencies");
      }
    }
  }
  if (hasAlias && !isToken((p as { useAlias: unknown }).useAlias)) fail("invalid alias token");
  if ("useClass" in p) {
    if (!isConstructor(p.useClass)) fail("invalid useClass constructor");
    const requiredArgs = requiredConstructorArity(p.useClass);
    if (p.inject !== undefined && p.inject.length < requiredArgs)
      fail(
        `missing inject tokens for ${getTokenName(p.provide)} (inject has ${p.inject.length}, but ${p.useClass.name || "useClass"} constructor requires ${requiredArgs} parameter(s); optional parameters like "arg?: T" still count toward Function.length at runtime — list { token, optional: true } in inject or use a default value)`,
      );
  }
  if ("useFactory" in p) {
    if (!isFunc(p.useFactory)) fail("expected a factory function");
    const provided = p.inject?.length ?? 0;
    if (provided < p.useFactory.length)
      fail(
        `missing inject tokens for ${getTokenName(p.provide)} (inject has ${provided}, but useFactory declares ${p.useFactory.length} parameter(s); TypeScript optional parameters like "arg?: T" still count toward Function.length at runtime — list { token, optional: true } in inject or use a default value like "arg = undefined")`,
      );
  }
}
