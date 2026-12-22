import { fastJsonKeyPrefix, isCleanJsonString } from "../../formats/json.ts";
import { LOG_LEVEL_WEIGHTS, type ActiveLogLevel } from "../../levels.ts";
import type { LogTemplateFieldType } from "../../types.ts";
import { RESERVED_KEYS } from "../context.ts";
import type { LoggerRuntime } from "../runtime.ts";
import { noopSlotFormatter, makeSlotFormatter } from "./slots.ts";

export function createTemplatePlan(
  runtime: LoggerRuntime,
  level: ActiveLogLevel,
  hasFixedMessage: boolean,
  fixedMessage: string,
  fieldKeys: string[],
  fieldTypes: LogTemplateFieldType[],
) {
  const { state } = runtime;
  const {
    staticBusinessKeys,
    sHasError,
    sHasEvent,
    sHasTraceId,
    sHasSpanId,
    sHasRequestId,
    staticHeaderJson,
    staticFullJson,
    hasStaticKeyOverlap,
    canZeroDynamicFast,
  } = runtime.fields;
  const { directTransport, directRawTransport, staticFullCloseEol } = runtime.output;
  const sanitizer = state.sanitizer;
  const maxKeys = sanitizer.maxKeys;
  const keyCache = sanitizer.keyJsonCache;
  const len = fieldKeys.length;
  const keyPrefixes: string[] = new Array(len);
  const maskedFlags: boolean[] = new Array(len);
  const maskedFragments: string[] = new Array(len);
  const slotFormatters: Array<(val: unknown) => string> = new Array(len);
  const seenKeys = new Set<string>();
  let errorSlotIndex = -1;
  let eventSlotIndex = -1;
  let traceIdSlotIndex = -1;
  let spanIdSlotIndex = -1;
  let requestIdSlotIndex = -1;
  let businessFieldCount = 0;
  let hasDynamicPackageField = false;
  let canFastTemplate = canZeroDynamicFast && sanitizer.isSimpleMask;

  for (let i = 0; i < len; i++) {
    const k = fieldKeys[i]!;
    const typeHint = fieldTypes[i]!;
    if (k === "package") hasDynamicPackageField = true;
    if (seenKeys.has(k) || k === "__proto__") canFastTemplate = false;
    seenKeys.add(k);
    if (k === "error") {
      if (errorSlotIndex !== -1 || sHasError) {
        canFastTemplate = false;
      } else {
        errorSlotIndex = i;
      }
      keyPrefixes[i] = "";
      maskedFlags[i] = false;
      maskedFragments[i] = "";
      slotFormatters[i] = noopSlotFormatter;
      continue;
    }
    if (k === "event") {
      if (eventSlotIndex !== -1 || sHasEvent) {
        canFastTemplate = false;
      } else {
        eventSlotIndex = i;
      }
      keyPrefixes[i] = "";
      maskedFlags[i] = false;
      maskedFragments[i] = "";
      slotFormatters[i] = noopSlotFormatter;
      continue;
    }
    if (k === "traceId") {
      if (traceIdSlotIndex !== -1 || sHasTraceId) {
        canFastTemplate = false;
      } else {
        traceIdSlotIndex = i;
      }
      keyPrefixes[i] = "";
      maskedFlags[i] = false;
      maskedFragments[i] = "";
      slotFormatters[i] = noopSlotFormatter;
      continue;
    }
    if (k === "spanId") {
      if (spanIdSlotIndex !== -1 || sHasSpanId) {
        canFastTemplate = false;
      } else {
        spanIdSlotIndex = i;
      }
      keyPrefixes[i] = "";
      maskedFlags[i] = false;
      maskedFragments[i] = "";
      slotFormatters[i] = noopSlotFormatter;
      continue;
    }
    if (k === "requestId") {
      if (requestIdSlotIndex !== -1 || sHasRequestId) {
        canFastTemplate = false;
      } else {
        requestIdSlotIndex = i;
      }
      keyPrefixes[i] = "";
      maskedFlags[i] = false;
      maskedFragments[i] = "";
      slotFormatters[i] = noopSlotFormatter;
      continue;
    }
    if (RESERVED_KEYS.has(k) || hasStaticKeyOverlap(k)) {
      canFastTemplate = false;
    }
    businessFieldCount++;
    const kp = fastJsonKeyPrefix(k);
    keyPrefixes[i] = kp;
    const masked = sanitizer.hasMaskRules && sanitizer.isFieldMasked(k);
    maskedFlags[i] = masked;
    const mf = masked ? kp + sanitizer.replacementJson : "";
    maskedFragments[i] = mf;
    slotFormatters[i] = makeSlotFormatter(sanitizer, k, kp, typeHint, masked, mf);
  }

  const hasHeaderSlot =
    eventSlotIndex !== -1 ||
    traceIdSlotIndex !== -1 ||
    spanIdSlotIndex !== -1 ||
    requestIdSlotIndex !== -1;
  const isSingleRequestIdHeader =
    staticHeaderJson.length === 0 &&
    requestIdSlotIndex !== -1 &&
    eventSlotIndex === -1 &&
    traceIdSlotIndex === -1 &&
    spanIdSlotIndex === -1;
  const isSingleEventHeader =
    staticHeaderJson.length === 0 &&
    eventSlotIndex !== -1 &&
    requestIdSlotIndex === -1 &&
    traceIdSlotIndex === -1 &&
    spanIdSlotIndex === -1;
  if (staticBusinessKeys.length + businessFieldCount > maxKeys) {
    canFastTemplate = false;
  }

  const fixedMsgPart = hasFixedMessage
    ? isCleanJsonString(fixedMessage)
      ? `"${fixedMessage}"`
      : JSON.stringify(fixedMessage)
    : "";
  const preFixedMsgAndStatic = `${fixedMsgPart}${staticFullJson}`;
  const preFixedMsgStaticCloseEol = `${fixedMsgPart}${staticFullCloseEol}`;
  const quoteStaticFull = `"${staticFullJson}`;
  const levelWeight = LOG_LEVEL_WEIGHTS[level];
  const rawT = directRawTransport!;
  const dt = directTransport!;

  return {
    level,
    hasFixedMessage,
    fixedMessage,
    fieldKeys,
    fieldTypes,
    sanitizer,
    maxKeys,
    keyCache,
    len,
    keyPrefixes,
    maskedFlags,
    maskedFragments,
    slotFormatters,
    seenKeys,
    errorSlotIndex,
    eventSlotIndex,
    traceIdSlotIndex,
    spanIdSlotIndex,
    requestIdSlotIndex,
    businessFieldCount,
    hasDynamicPackageField,
    canFastTemplate,
    hasHeaderSlot,
    isSingleRequestIdHeader,
    isSingleEventHeader,
    fixedMsgPart,
    preFixedMsgAndStatic,
    preFixedMsgStaticCloseEol,
    quoteStaticFull,
    levelWeight,
    rawT,
    dt,
  };
}

export type TemplatePlan = ReturnType<typeof createTemplatePlan>;
