import type { LoggerRuntime } from "../runtime.ts";
import type { LogEmitter } from "../methods.ts";
import type { TemplatePlan } from "./plan.ts";
import { createTemplateHeaders } from "./headers.ts";
import { createFallbackEmitter } from "./fallback.ts";
import { createEntryEmitter } from "./entry.ts";

export enum TemplateMode {
  Disabled,
  DirectRaw,
  Direct,
  Entry,
  Fallback,
}

export function createTemplateRuntime(
  runtime: LoggerRuntime,
  plan: TemplatePlan,
  emit: LogEmitter,
) {
  const { state, levels, syncLevelCache } = runtime;
  const { isDefaultTimestamp } = runtime.fields;
  const {
    singleTransport,
    hasDefaultJsonFormat,
    directTransport,
    directRawTransport,
    directTransportMinWeight,
    singleTransportMinWeight,
  } = runtime.output;
  const { hasDynamicPackageField, canFastTemplate, levelWeight } = plan;
  const binding = { mode: TemplateMode.Disabled };
  const rebindTemplate = (): void => {
    if (levels.version !== state.version) syncLevelCache();
    if (
      state.closed ||
      (levelWeight < levels.minWeight && (!levels.hasPackageLevels || !hasDynamicPackageField))
    ) {
      binding.mode = TemplateMode.Disabled;
      return;
    }
    if (
      directRawTransport !== undefined &&
      isDefaultTimestamp &&
      canFastTemplate &&
      state.contextProviders.length === 0 &&
      levelWeight >= directTransportMinWeight
    ) {
      binding.mode = TemplateMode.DirectRaw;
      return;
    }
    if (
      directTransport !== undefined &&
      canFastTemplate &&
      state.contextProviders.length === 0 &&
      levelWeight >= directTransportMinWeight
    ) {
      binding.mode = TemplateMode.Direct;
      return;
    }
    if (
      singleTransport !== undefined &&
      hasDefaultJsonFormat &&
      canFastTemplate &&
      state.contextProviders.length === 0 &&
      levelWeight >= singleTransportMinWeight
    ) {
      binding.mode = TemplateMode.Entry;
      return;
    }
    binding.mode = TemplateMode.Fallback;
  };

  const headers = createTemplateHeaders(runtime, plan);
  const emitFallback = createFallbackEmitter(runtime, plan, headers, emit);
  const emitEntryFast = createEntryEmitter(runtime, plan, headers, emitFallback);
  return { runtime, plan, binding, headers, emitFallback, emitEntryFast, rebindTemplate };
}

export type TemplateRuntime = ReturnType<typeof createTemplateRuntime>;
export type TemplateEmitter = (...args: unknown[]) => void;
