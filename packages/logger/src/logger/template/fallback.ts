import { getLogContext } from "../../context.ts";
import { setProp } from "../../internal.ts";
import type { LoggerRuntime } from "../runtime.ts";
import type { LogEmitter } from "../methods.ts";
import type { TemplatePlan } from "./plan.ts";
import type { TemplateHeaders } from "./headers.ts";

export function createFallbackEmitter(
  runtime: LoggerRuntime,
  plan: TemplatePlan,
  headers: TemplateHeaders,
  emit: LogEmitter,
) {
  const { state, levels, syncLevelCache } = runtime;
  const { sHasError } = runtime.fields;
  const { level, fieldKeys, len, errorSlotIndex, hasDynamicPackageField, levelWeight } = plan;
  const { readSlotArg } = headers;
  const emitFallback = (
    msg: string,
    v0?: unknown,
    v1?: unknown,
    v2?: unknown,
    v3?: unknown,
    v4?: unknown,
    rest?: readonly unknown[],
  ): void => {
    if (levels.version !== state.version) syncLevelCache();
    if (state.closed) return;
    if (levelWeight < levels.minWeight && (!levels.hasPackageLevels || !hasDynamicPackageField)) {
      return;
    }
    let errArg: unknown;
    let hoistErr = false;
    if (errorSlotIndex !== -1 && !sHasError) {
      const alsCheck = state.useAsyncContext ? getLogContext() : undefined;
      if (
        alsCheck === undefined ||
        !Object.hasOwn(alsCheck, "error") ||
        alsCheck.error === undefined
      ) {
        hoistErr = true;
        errArg = readSlotArg(errorSlotIndex, v0, v1, v2, v3, v4, rest);
      }
    }
    let callContext: Record<string, unknown> | undefined;
    if (rest !== undefined) {
      for (let i = 0; i < len; i++) {
        if (hoistErr && i === errorSlotIndex) continue;
        const val = rest[i];
        if (val !== undefined) {
          if (callContext === undefined) callContext = {};
          setProp(callContext, fieldKeys[i]!, val);
        }
      }
    } else {
      if (len > 0 && v0 !== undefined && !(hoistErr && errorSlotIndex === 0)) {
        callContext = {};
        setProp(callContext, fieldKeys[0]!, v0);
      }
      if (len > 1 && v1 !== undefined && !(hoistErr && errorSlotIndex === 1)) {
        if (callContext === undefined) callContext = {};
        setProp(callContext, fieldKeys[1]!, v1);
      }
      if (len > 2 && v2 !== undefined && !(hoistErr && errorSlotIndex === 2)) {
        if (callContext === undefined) callContext = {};
        setProp(callContext, fieldKeys[2]!, v2);
      }
      if (len > 3 && v3 !== undefined && !(hoistErr && errorSlotIndex === 3)) {
        if (callContext === undefined) callContext = {};
        setProp(callContext, fieldKeys[3]!, v3);
      }
      if (len > 4 && v4 !== undefined && !(hoistErr && errorSlotIndex === 4)) {
        if (callContext === undefined) callContext = {};
        setProp(callContext, fieldKeys[4]!, v4);
      }
    }
    emit(level, levelWeight, msg, errArg, callContext);
  };

  return emitFallback;
}

export type FallbackEmitter = ReturnType<typeof createFallbackEmitter>;
