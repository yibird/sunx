import { getLogContext } from "../../context.ts";
import { isCleanJsonString } from "../../formats/json.ts";
import { getCachedTimestampJsonPrefix } from "../../internal.ts";
import { TemplateMode, type TemplateRuntime, type TemplateEmitter } from "./runtime.ts";

export function createVariadicEmitter(template: TemplateRuntime): TemplateEmitter {
  const { binding, emitFallback, emitEntryFast } = template;
  const { state } = template.runtime;
  const { staticHeaderJson, staticBusinessJson } = template.runtime.fields;
  const {
    directCloseEol,
    readJsonTimestampPrefix,
    dispatchDirectRaw,
    emitDirectLine,
    serializeTemplateError,
  } = template.runtime.output;
  const {
    level,
    hasFixedMessage,
    fixedMessage,
    len,
    slotFormatters,
    errorSlotIndex,
    eventSlotIndex,
    traceIdSlotIndex,
    spanIdSlotIndex,
    requestIdSlotIndex,
    hasHeaderSlot,
    fixedMsgPart,
    rawT,
    dt,
  } = template.plan;
  const { tryBuildAlsForDirect, tryBuildHeaderJsonDirect, resolveHeaderFields } = template.headers;
  let emitter: (...args: unknown[]) => void;
  const formatSlotsLoop = (vals: readonly unknown[]): { dyn: string; errJson: string } => {
    let dyn = "";
    let errJson = "";
    for (let i = 0; i < len; i++) {
      const val = vals[i];
      if (val === undefined) continue;
      if (i === errorSlotIndex) {
        errJson = serializeTemplateError(val);
        continue;
      }
      if (
        i === eventSlotIndex ||
        i === traceIdSlotIndex ||
        i === spanIdSlotIndex ||
        i === requestIdSlotIndex
      ) {
        continue;
      }
      dyn += slotFormatters[i]!(val);
    }
    return { dyn, errJson };
  };

  if (hasFixedMessage) {
    emitter = (...vals: unknown[]) => {
      if (binding.mode === TemplateMode.Disabled) return;
      const als = state.useAsyncContext ? getLogContext() : undefined;
      if (binding.mode === TemplateMode.DirectRaw || binding.mode === TemplateMode.Direct) {
        const { dyn, errJson } = formatSlotsLoop(vals);
        if (als === undefined) {
          const hdr = hasHeaderSlot
            ? tryBuildHeaderJsonDirect(undefined, undefined, undefined, undefined, undefined, vals)
            : staticHeaderJson;
          if (hdr === undefined) {
            emitFallback(fixedMessage, undefined, undefined, undefined, undefined, undefined, vals);
            return;
          }
          if (binding.mode === TemplateMode.DirectRaw) {
            dispatchDirectRaw(
              rawT,
              `${getCachedTimestampJsonPrefix(level)}${fixedMsgPart}${hdr}${staticBusinessJson}${dyn}${errJson}${directCloseEol}`,
              level,
            );
          } else {
            emitDirectLine(
              dt,
              level,
              `${readJsonTimestampPrefix(level)}${fixedMsgPart}${hdr}${staticBusinessJson}${dyn}${errJson}}`,
            );
          }
          return;
        }
        const built = tryBuildAlsForDirect(als);
        if (built === undefined) {
          emitFallback(fixedMessage, undefined, undefined, undefined, undefined, undefined, vals);
          return;
        }
        let hdr = built.hdr;
        if (hasHeaderSlot) {
          const resolved = resolveHeaderFields(
            built.event,
            built.pkg,
            built.traceId,
            built.spanId,
            built.requestId,
            undefined,
            undefined,
            undefined,
            undefined,
            undefined,
            vals,
          );
          if (resolved === undefined) {
            emitFallback(fixedMessage, undefined, undefined, undefined, undefined, undefined, vals);
            return;
          }
          hdr = resolved.hdr;
        }
        const body = state.hasBase
          ? `${staticBusinessJson}${built.alsOut}${dyn}`
          : `${built.alsOut}${staticBusinessJson}${dyn}`;
        if (binding.mode === TemplateMode.DirectRaw) {
          dispatchDirectRaw(
            rawT,
            `${getCachedTimestampJsonPrefix(level)}${fixedMsgPart}${hdr}${body}${errJson}${directCloseEol}`,
            level,
          );
        } else {
          emitDirectLine(
            dt,
            level,
            `${readJsonTimestampPrefix(level)}${fixedMsgPart}${hdr}${body}${errJson}}`,
          );
        }
        return;
      }
      if (binding.mode === TemplateMode.Entry) {
        emitEntryFast(
          fixedMessage,
          als,
          undefined,
          undefined,
          undefined,
          undefined,
          undefined,
          vals,
        );
        return;
      }
      emitFallback(fixedMessage, undefined, undefined, undefined, undefined, undefined, vals);
    };
  } else {
    emitter = (msg: unknown, ...vals: unknown[]) => {
      if (binding.mode === TemplateMode.Disabled) return;
      const msgStr = typeof msg === "string" ? msg : String(msg);
      const als = state.useAsyncContext ? getLogContext() : undefined;
      if (binding.mode === TemplateMode.DirectRaw || binding.mode === TemplateMode.Direct) {
        const { dyn, errJson } = formatSlotsLoop(vals);
        const msgPart = isCleanJsonString(msgStr) ? `"${msgStr}"` : JSON.stringify(msgStr);
        if (als === undefined) {
          const hdr = hasHeaderSlot
            ? tryBuildHeaderJsonDirect(undefined, undefined, undefined, undefined, undefined, vals)
            : staticHeaderJson;
          if (hdr === undefined) {
            emitFallback(msgStr, undefined, undefined, undefined, undefined, undefined, vals);
            return;
          }
          if (binding.mode === TemplateMode.DirectRaw) {
            dispatchDirectRaw(
              rawT,
              `${getCachedTimestampJsonPrefix(level)}${msgPart}${hdr}${staticBusinessJson}${dyn}${errJson}${directCloseEol}`,
              level,
            );
          } else {
            emitDirectLine(
              dt,
              level,
              `${readJsonTimestampPrefix(level)}${msgPart}${hdr}${staticBusinessJson}${dyn}${errJson}}`,
            );
          }
          return;
        }
        const built = tryBuildAlsForDirect(als);
        if (built === undefined) {
          emitFallback(msgStr, undefined, undefined, undefined, undefined, undefined, vals);
          return;
        }
        let hdr = built.hdr;
        if (hasHeaderSlot) {
          const resolved = resolveHeaderFields(
            built.event,
            built.pkg,
            built.traceId,
            built.spanId,
            built.requestId,
            undefined,
            undefined,
            undefined,
            undefined,
            undefined,
            vals,
          );
          if (resolved === undefined) {
            emitFallback(msgStr, undefined, undefined, undefined, undefined, undefined, vals);
            return;
          }
          hdr = resolved.hdr;
        }
        const body = state.hasBase
          ? `${staticBusinessJson}${built.alsOut}${dyn}`
          : `${built.alsOut}${staticBusinessJson}${dyn}`;
        if (binding.mode === TemplateMode.DirectRaw) {
          dispatchDirectRaw(
            rawT,
            `${getCachedTimestampJsonPrefix(level)}${msgPart}${hdr}${body}${errJson}${directCloseEol}`,
            level,
          );
        } else {
          emitDirectLine(
            dt,
            level,
            `${readJsonTimestampPrefix(level)}${msgPart}${hdr}${body}${errJson}}`,
          );
        }
        return;
      }
      if (binding.mode === TemplateMode.Entry) {
        emitEntryFast(msgStr, als, undefined, undefined, undefined, undefined, undefined, vals);
        return;
      }
      emitFallback(msgStr, undefined, undefined, undefined, undefined, undefined, vals);
    };
  }
  return emitter;
}
