import type { ModuleInput, ProviderLike } from "@sunxjs/core";
import type { TestingModuleMetadata } from "./module-options.ts";
import { isArray, isFunc } from "@sunxjs/core/internal";

export function isModuleClassOrDynamic(input: unknown): input is ModuleInput {
  if (isFunc(input)) return true;
  if (!input || typeof input !== "object" || isArray(input)) return false;
  if ("module" in input) return true;
  return false;
}

export function hasHttpMetadata(meta: TestingModuleMetadata): boolean {
  return (
    meta.controllers !== undefined ||
    meta.gateways !== undefined ||
    meta.middleware !== undefined ||
    meta.prefix !== undefined ||
    meta.http !== undefined
  );
}

export function extractClassToken(entry: unknown): ProviderLike | undefined {
  if (isFunc(entry)) return entry as ProviderLike;
  if (entry && typeof entry === "object") {
    if ("controller" in entry && isFunc((entry as { controller?: unknown }).controller)) {
      return (entry as { controller: ProviderLike }).controller;
    }
    if ("gateway" in entry && isFunc((entry as { gateway?: unknown }).gateway)) {
      return (entry as { gateway: ProviderLike }).gateway;
    }
  }
  return undefined;
}

export function providerTokenOf(p: ProviderLike): unknown {
  return isFunc(p) ? p : (p as { provide?: unknown })?.provide;
}
