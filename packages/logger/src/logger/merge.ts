import type { LogContext } from "@sunxjs/core";
import { setProp } from "../internal.ts";
import type { CompiledSanitizer } from "../sanitize/index.ts";
import { nonEmptyString } from "./state.ts";

export interface FastMergeBox {
  context: Record<string, unknown> | undefined;
  collisions: Record<string, unknown> | undefined;
  keyCount: number;
  overflowed: boolean;
  hasTimestamp: boolean;
  rawTimestamp: unknown;
  hasLevel: boolean;
  rawLevel: unknown;
  hasMessage: boolean;
  rawMessage: unknown;
  hasError: boolean;
  ctxError: unknown;
  hasEvent: boolean;
  rawEvent: unknown;
  hasPkg: boolean;
  rawPkg: unknown;
  hasTraceId: boolean;
  rawTraceId: unknown;
  hasSpanId: boolean;
  rawSpanId: unknown;
  hasRequestId: boolean;
  rawRequestId: unknown;
}

function createFastMergeBox(): FastMergeBox {
  return {
    context: undefined,
    collisions: undefined,
    keyCount: 0,
    overflowed: false,
    hasTimestamp: false,
    rawTimestamp: undefined,
    hasLevel: false,
    rawLevel: undefined,
    hasMessage: false,
    rawMessage: undefined,
    hasError: false,
    ctxError: undefined,
    hasEvent: false,
    rawEvent: undefined,
    hasPkg: false,
    rawPkg: undefined,
    hasTraceId: false,
    rawTraceId: undefined,
    hasSpanId: false,
    rawSpanId: undefined,
    hasRequestId: false,
    rawRequestId: undefined,
  };
}

function resetFastMergeBox(box: FastMergeBox): void {
  box.context = undefined;
  box.collisions = undefined;
  box.keyCount = 0;
  box.overflowed = false;
  box.hasTimestamp = false;
  box.rawTimestamp = undefined;
  box.hasLevel = false;
  box.rawLevel = undefined;
  box.hasMessage = false;
  box.rawMessage = undefined;
  box.hasError = false;
  box.ctxError = undefined;
  box.hasEvent = false;
  box.rawEvent = undefined;
  box.hasPkg = false;
  box.rawPkg = undefined;
  box.hasTraceId = false;
  box.rawTraceId = undefined;
  box.hasSpanId = false;
  box.rawSpanId = undefined;
  box.hasRequestId = false;
  box.rawRequestId = undefined;
}

/** 可重入复用的合并暂存盒：取用前摘除、分发前归还，确保重入日志绝不相互覆盖。 */
let SCRATCH_MERGE_BOX: FastMergeBox | undefined = createFastMergeBox();

export function acquireMergeBox(): FastMergeBox {
  const box = SCRATCH_MERGE_BOX;
  if (box !== undefined) {
    SCRATCH_MERGE_BOX = undefined;
    return box;
  }
  return createFastMergeBox();
}

export function releaseMergeBox(box: FastMergeBox): void {
  resetFastMergeBox(box);
  SCRATCH_MERGE_BOX = box;
}

export function absorbDynamicSanitized(
  box: FastMergeBox,
  source: LogContext | undefined,
  sanitizer: CompiledSanitizer,
  maxKeys: number,
  skipRecord?: Readonly<Record<string, unknown>>,
): void {
  if (!source) return;
  for (const key in source) {
    if (!Object.hasOwn(source, key)) continue;
    const value = source[key];
    if (value === undefined) continue;
    if (skipRecord !== undefined && Object.hasOwn(skipRecord, key)) continue;
    if (key.length >= 5 && key.length <= 9) {
      switch (key) {
        case "timestamp":
          box.hasTimestamp = true;
          box.rawTimestamp = value;
          continue;
        case "level":
          box.hasLevel = true;
          box.rawLevel = value;
          continue;
        case "message":
          box.hasMessage = true;
          box.rawMessage = value;
          continue;
        case "error":
          box.hasError = true;
          box.ctxError = value;
          continue;
        case "event":
          box.hasEvent = true;
          box.rawEvent = value;
          continue;
        case "package":
          box.hasPkg = true;
          box.rawPkg = value;
          continue;
        case "traceId":
          box.hasTraceId = true;
          box.rawTraceId = value;
          continue;
        case "spanId":
          box.hasSpanId = true;
          box.rawSpanId = value;
          continue;
        case "requestId":
          box.hasRequestId = true;
          box.rawRequestId = value;
          continue;
      }
    }
    const target = (box.context ??= {});
    if (!Object.hasOwn(target, key)) {
      if (box.keyCount >= maxKeys) {
        box.keyCount++;
        box.overflowed = true;
        continue;
      }
      box.keyCount++;
    }
    setProp(target, key, sanitizer.sanitizeField(key, value));
  }
}

export function recordFastCollision(
  box: FastMergeBox,
  sanitizer: CompiledSanitizer,
  key: string,
  value: unknown,
): void {
  const sanitized = sanitizer.sanitizeField(key, value);
  if (sanitized === undefined) return;
  if (box.collisions === undefined) box.collisions = {};
  setProp(box.collisions, key, sanitized);
}

export function resolveFastCorrelationField(
  box: FastMergeBox,
  sanitizer: CompiledSanitizer,
  key: "traceId" | "spanId" | "requestId",
  authoritative: string | undefined,
  hadMerged: boolean,
  mergedVal: unknown,
  callContext: LogContext | undefined,
  hasStatic: boolean,
  staticContext: Readonly<Record<string, unknown>>,
): string | undefined {
  if (authoritative !== undefined) {
    const hasCall =
      callContext !== undefined &&
      Object.hasOwn(callContext, key) &&
      callContext[key] !== undefined;
    if (hasCall) {
      const callVal = callContext[key];
      if (callVal !== authoritative) recordFastCollision(box, sanitizer, key, callVal);
    } else if (hasStatic && Object.hasOwn(staticContext, key)) {
      const staticVal = staticContext[key];
      if (staticVal !== authoritative) recordFastCollision(box, sanitizer, key, staticVal);
    }
    return authoritative;
  }
  if (!hadMerged) return undefined;
  const valid = nonEmptyString(mergedVal);
  if (valid !== undefined) return valid;
  recordFastCollision(box, sanitizer, key, mergedVal);
  return undefined;
}
