import type { LogContext } from "@sunxjs/core";
import { isCleanJsonString } from "../../formats/json.ts";
import { getCachedTimestampJsonPrefix, getCachedTimestampJsonPrefixQ } from "../../internal.ts";
import { noopSlotFormatter } from "./slots.ts";
import { TemplateMode, type TemplateRuntime } from "./runtime.ts";

export function prepareCompactSlots(template: TemplateRuntime) {
  const { binding, emitFallback } = template;
  const { state } = template.runtime;
  const { staticBusinessJson, staticFullJson } = template.runtime.fields;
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
    len,
    slotFormatters,
    errorSlotIndex,
    fixedMsgPart,
    preFixedMsgAndStatic,
    quoteStaticFull,
    rawT,
    dt,
  } = template.plan;
  const { tryBuildAlsForDirect } = template.headers;
  const f0 = len > 0 ? slotFormatters[0]! : noopSlotFormatter;
  const f1 = len > 1 ? slotFormatters[1]! : noopSlotFormatter;
  const f2 = len > 2 ? slotFormatters[2]! : noopSlotFormatter;
  const f3 = len > 3 ? slotFormatters[3]! : noopSlotFormatter;
  const f4 = len > 4 ? slotFormatters[4]! : noopSlotFormatter;
  const hasErrSlot = errorSlotIndex !== -1;

  const emitExactDirect = (
    msgStr: string,
    dyn: string,
    errJson: string,
    als: LogContext | undefined,
    v0: unknown,
    v1: unknown,
    v2: unknown,
    v3: unknown,
    v4: unknown,
  ): void => {
    if (binding.mode === TemplateMode.DirectRaw) {
      if (als === undefined) {
        if (hasFixedMessage) {
          dispatchDirectRaw(
            rawT,
            `${getCachedTimestampJsonPrefix(level)}${preFixedMsgAndStatic}${dyn}${errJson}${directCloseEol}`,
            level,
          );
        } else if (isCleanJsonString(msgStr)) {
          dispatchDirectRaw(
            rawT,
            `${getCachedTimestampJsonPrefixQ(level)}${msgStr}${quoteStaticFull}${dyn}${errJson}${directCloseEol}`,
            level,
          );
        } else {
          dispatchDirectRaw(
            rawT,
            `${getCachedTimestampJsonPrefix(level)}${JSON.stringify(msgStr)}${staticFullJson}${dyn}${errJson}${directCloseEol}`,
            level,
          );
        }
        return;
      }
      const built = tryBuildAlsForDirect(als);
      if (built !== undefined) {
        const body = state.hasBase
          ? `${staticBusinessJson}${built.alsOut}${dyn}`
          : `${built.alsOut}${staticBusinessJson}${dyn}`;
        const msgPart = hasFixedMessage
          ? fixedMsgPart
          : isCleanJsonString(msgStr)
            ? `"${msgStr}"`
            : JSON.stringify(msgStr);
        dispatchDirectRaw(
          rawT,
          `${getCachedTimestampJsonPrefix(level)}${msgPart}${built.hdr}${body}${errJson}${directCloseEol}`,
          level,
        );
        return;
      }
      emitFallback(msgStr, v0, v1, v2, v3, v4);
      return;
    }
    const msgPart = hasFixedMessage
      ? fixedMsgPart
      : isCleanJsonString(msgStr)
        ? `"${msgStr}"`
        : JSON.stringify(msgStr);
    if (als === undefined) {
      emitDirectLine(
        dt,
        level,
        `${readJsonTimestampPrefix(level)}${msgPart}${staticFullJson}${dyn}${errJson}}`,
      );
      return;
    }
    const built = tryBuildAlsForDirect(als);
    if (built !== undefined) {
      const body = state.hasBase
        ? `${staticBusinessJson}${built.alsOut}${dyn}`
        : `${built.alsOut}${staticBusinessJson}${dyn}`;
      emitDirectLine(
        dt,
        level,
        `${readJsonTimestampPrefix(level)}${msgPart}${built.hdr}${body}${errJson}}`,
      );
      return;
    }
    emitFallback(msgStr, v0, v1, v2, v3, v4);
  };

  const readErrSlot = (v0: unknown, v1: unknown, v2: unknown, v3: unknown, v4: unknown): string => {
    const errVal =
      errorSlotIndex === 0
        ? v0
        : errorSlotIndex === 1
          ? v1
          : errorSlotIndex === 2
            ? v2
            : errorSlotIndex === 3
              ? v3
              : v4;
    return errVal !== undefined ? serializeTemplateError(errVal) : "";
  };

  return { f0, f1, f2, f3, f4, hasErrSlot, emitExactDirect, readErrSlot };
}

export type CompactSlots = ReturnType<typeof prepareCompactSlots>;
