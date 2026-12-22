import type { ModuleInput, ProviderLike } from "@sunxjs/core";
import type { TestingModuleMetadata } from "./module-options.ts";

export function isModuleClassOrDynamic(input: unknown): input is ModuleInput {
  if (typeof input === "function") return true;
  if (!input || typeof input !== "object" || Array.isArray(input)) return false;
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
  if (typeof entry === "function") return entry as ProviderLike;
  if (entry && typeof entry === "object") {
    if (
      "controller" in entry &&
      typeof (entry as { controller?: unknown }).controller === "function"
    ) {
      return (entry as { controller: ProviderLike }).controller;
    }
    if ("gateway" in entry && typeof (entry as { gateway?: unknown }).gateway === "function") {
      return (entry as { gateway: ProviderLike }).gateway;
    }
  }
  return undefined;
}

export function providerTokenOf(p: ProviderLike): unknown {
  return typeof p === "function" ? p : (p as { provide?: unknown })?.provide;
}
