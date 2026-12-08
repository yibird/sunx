import {
  readModuleDefinition,
  type DynamicModule,
  type InjectionToken,
  type ModuleDefinition,
  type ModuleInput,
  type ProviderLike,
} from "@sunx/core";
import { getControllerMetadata } from "../route/metadata.ts";
import type { ControllerEntry } from "./options.ts";

/** 读取模块自身的本地 Provider 列表（动态模块会合并其基础模块）。 */
function providersOf(input: ModuleInput): readonly ProviderLike[] {
  const definition = readModuleDefinition(input);
  const base = (definition as Partial<DynamicModule>).module;
  const baseDefinition: ModuleDefinition | undefined =
    base === undefined ? undefined : readModuleDefinition(base);
  return [...(baseDefinition?.providers ?? []), ...(definition.providers ?? [])];
}

function controllerFromProvider(provider: ProviderLike): InjectionToken<object> | undefined {
  let token: unknown;
  let value: unknown;

  if (typeof provider === "function") {
    token = provider;
    value = provider;
  } else if (provider !== null && typeof provider === "object") {
    token = provider.provide;
    if ("useClass" in provider) value = provider.useClass;
    else if ("useValue" in provider) value = provider.useValue;
    else return undefined;
  } else {
    return undefined;
  }

  if (typeof token !== "function" && typeof token !== "string" && typeof token !== "symbol")
    return undefined;
  const ctor =
    typeof value === "function"
      ? value
      : value !== null && typeof value === "object"
        ? (value as object).constructor
        : undefined;
  if (typeof ctor !== "function" || !getControllerMetadata(ctor)) return undefined;
  return token as InjectionToken<object>;
}

/**
 * 扫描列出的模块自身（含动态模块 base 合并）的 @Controller class Provider。
 * 与 HttpModuleOptions.modules 一致：不递归 imports；写字段/工厂/alias Controller 仍需显式 controllers。
 */
export function controllersFromModules(
  modules: readonly ModuleInput[],
): readonly ControllerEntry[] {
  const entries: ControllerEntry[] = [];
  const visited = new Set<ModuleInput>();

  for (const definition of modules) {
    if (
      definition === null ||
      (typeof definition !== "object" && typeof definition !== "function") ||
      visited.has(definition)
    )
      continue;
    visited.add(definition);
    const seenTokens = new Set<InjectionToken>();
    for (const provider of providersOf(definition)) {
      const controller = controllerFromProvider(provider);
      if (!controller || seenTokens.has(controller)) continue;
      seenTokens.add(controller);
      entries.push({ controller, module: definition });
    }
  }

  return Object.freeze(entries);
}
