// @sunxjs/transform-ignore
import type { InjectionToken } from "../contracts.ts";
import { ProviderNotExportedError, ProviderNotFoundError } from "../error.ts";
import { getTokenName } from "../token.ts";
import type { CompiledProvider, CompiledModule } from "./graph.ts";

/** 返回 Provider 在诊断和错误路径中的稳定名称（编译期已缓存）。 */
export function providerName(p: CompiledProvider): string {
  return p.name;
}

/** 无异常快速查找：返回可见 Provider，或标明是未导出私有 Provider 还是完全缺失。 */
export function tryLookup(
  module: CompiledModule,
  token: InjectionToken,
):
  | { readonly found: true; readonly provider: CompiledProvider; readonly privateOwner: undefined }
  | {
      readonly found: false;
      readonly provider: undefined;
      readonly privateOwner: CompiledModule | undefined;
    } {
  const provider = module.visible.get(token);
  if (provider) return { found: true, provider, privateOwner: undefined };
  const privateOwner = module.imports.find((m) => m.local.has(token));
  return { found: false, provider: undefined, privateOwner };
}

/** 扫描应用模块图，为跨模块不可见的 Provider 生成可操作的导入或 `global: true` 修复提示。 */
export function providerNotFoundHint(
  modules: readonly CompiledModule[],
  targetModule: CompiledModule,
  token: InjectionToken,
  tokenName: string,
): string | undefined {
  const exporters: string[] = [];
  const privateOwners: string[] = [];
  for (const mod of modules) {
    if (mod === targetModule || mod.name === "Core") continue;
    if (mod.exported.has(token)) {
      if (!exporters.includes(mod.name)) exporters.push(mod.name);
    } else if (mod.local.has(token)) {
      if (!privateOwners.includes(mod.name)) privateOwners.push(mod.name);
    }
  }
  if (exporters.length > 0) {
    const list = exporters.map((n) => `"${n}"`).join(", ");
    return `"${tokenName}" is exported by module ${list}. Import it into "${targetModule.name}" or configure it with { global: true }.`;
  }
  if (privateOwners.length > 0) {
    const list = privateOwners.map((n) => `"${n}"`).join(", ");
    return `"${tokenName}" is registered privately in module ${list}. Export it and import that module into "${targetModule.name}" (or mark it { global: true }).`;
  }
  return undefined;
}

/** 在模块的可见范围内查找 Provider；导入但未导出的 Token 会得到专门的错误。 */
export function lookup(
  module: CompiledModule,
  token: InjectionToken,
  stack: readonly CompiledProvider[],
): CompiledProvider {
  const result = tryLookup(module, token);
  if (result.found) return result.provider;
  const name = getTokenName(token);
  const path = [...stack.map(providerName), `${module.name}.${name}`];
  if (result.privateOwner) {
    throw new ProviderNotExportedError(name, module.name, path, result.privateOwner.name);
  }
  throw new ProviderNotFoundError(name, module.name, path);
}
