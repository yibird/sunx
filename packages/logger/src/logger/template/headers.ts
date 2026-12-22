import type { LogContext } from "@sunxjs/core";
import { fastJsonString, isCleanJsonString } from "../../formats/json.ts";
import { serializeFieldValueWithPrefix, inlineSanitizeAndSerializeField } from "../serialize.ts";
import type { LoggerRuntime } from "../runtime.ts";
import type { TemplatePlan } from "./plan.ts";

export function createTemplateHeaders(runtime: LoggerRuntime, plan: TemplatePlan) {
  const {
    sHasEvent,
    sHasPkg,
    sHasTraceId,
    sHasSpanId,
    sHasRequestId,
    preEvent,
    prePkg,
    preTraceId,
    preSpanId,
    preRequestId,
    staticHeaderJson,
    staticBusinessKeyCount,
    hasStaticKeyOverlap,
  } = runtime.fields;
  const {
    sanitizer,
    maxKeys,
    keyCache,
    seenKeys,
    eventSlotIndex,
    traceIdSlotIndex,
    spanIdSlotIndex,
    requestIdSlotIndex,
    businessFieldCount,
    isSingleRequestIdHeader,
    isSingleEventHeader,
  } = plan;
  const tryBuildAlsForDirect = (
    alsContext: LogContext,
  ):
    | {
        hdr: string;
        alsOut: string;
        event: string | undefined;
        pkg: string | undefined;
        traceId: string | undefined;
        spanId: string | undefined;
        requestId: string | undefined;
      }
    | undefined => {
    let dynEvent = preEvent;
    let dynPkg = prePkg;
    let dynTraceId = preTraceId;
    let dynSpanId = preSpanId;
    let dynRequestId = preRequestId;
    let hasDynHeader = false;
    let alsOut = "";
    let keyCount = staticBusinessKeyCount + businessFieldCount;

    for (const key in alsContext) {
      if (!Object.hasOwn(alsContext, key)) continue;
      const val = alsContext[key];
      if (val === undefined) continue;
      if (keyCache !== undefined) {
        let kEntry = keyCache.get(key);
        if (kEntry === undefined) kEntry = sanitizer.resolveKeyJson(key);
        if (kEntry.length === 0) {
          switch (key) {
            case "timestamp":
            case "level":
            case "message":
            case "error":
              return undefined;
            case "event":
              if (
                sHasEvent ||
                eventSlotIndex !== -1 ||
                typeof val !== "string" ||
                val.length === 0
              ) {
                return undefined;
              }
              dynEvent = val;
              hasDynHeader = true;
              continue;
            case "package":
              if (sHasPkg || typeof val !== "string" || val.length === 0) return undefined;
              dynPkg = val;
              hasDynHeader = true;
              continue;
            case "traceId":
              if (
                sHasTraceId ||
                traceIdSlotIndex !== -1 ||
                typeof val !== "string" ||
                val.length === 0
              ) {
                return undefined;
              }
              dynTraceId = val;
              hasDynHeader = true;
              continue;
            case "spanId":
              if (
                sHasSpanId ||
                spanIdSlotIndex !== -1 ||
                typeof val !== "string" ||
                val.length === 0
              ) {
                return undefined;
              }
              dynSpanId = val;
              hasDynHeader = true;
              continue;
            case "requestId":
              if (
                sHasRequestId ||
                requestIdSlotIndex !== -1 ||
                typeof val !== "string" ||
                val.length === 0
              ) {
                return undefined;
              }
              dynRequestId = val;
              hasDynHeader = true;
              continue;
          }
        }
        if (hasStaticKeyOverlap(key) || seenKeys.has(key)) return undefined;
        keyCount++;
        if (keyCount > maxKeys) return undefined;
        if (kEntry.charCodeAt(kEntry.length - 1) !== 58) {
          alsOut += kEntry;
          continue;
        }
        const part = serializeFieldValueWithPrefix(sanitizer, key, kEntry, val);
        if (part !== undefined) alsOut += part;
        continue;
      }
      if (key.length >= 5 && key.length <= 9) {
        switch (key) {
          case "timestamp":
          case "level":
          case "message":
          case "error":
            return undefined;
          case "event":
            if (sHasEvent || eventSlotIndex !== -1 || typeof val !== "string" || val.length === 0) {
              return undefined;
            }
            dynEvent = val;
            hasDynHeader = true;
            continue;
          case "package":
            if (sHasPkg || typeof val !== "string" || val.length === 0) return undefined;
            dynPkg = val;
            hasDynHeader = true;
            continue;
          case "traceId":
            if (
              sHasTraceId ||
              traceIdSlotIndex !== -1 ||
              typeof val !== "string" ||
              val.length === 0
            ) {
              return undefined;
            }
            dynTraceId = val;
            hasDynHeader = true;
            continue;
          case "spanId":
            if (
              sHasSpanId ||
              spanIdSlotIndex !== -1 ||
              typeof val !== "string" ||
              val.length === 0
            ) {
              return undefined;
            }
            dynSpanId = val;
            hasDynHeader = true;
            continue;
          case "requestId":
            if (
              sHasRequestId ||
              requestIdSlotIndex !== -1 ||
              typeof val !== "string" ||
              val.length === 0
            ) {
              return undefined;
            }
            dynRequestId = val;
            hasDynHeader = true;
            continue;
        }
      }
      if (hasStaticKeyOverlap(key) || seenKeys.has(key)) return undefined;
      keyCount++;
      if (keyCount > maxKeys) return undefined;
      const part = inlineSanitizeAndSerializeField(sanitizer, key, val);
      if (part !== undefined) alsOut += part;
    }

    let hdr = staticHeaderJson;
    if (hasDynHeader) {
      hdr = "";
      if (dynEvent !== undefined) hdr += `,"event":${fastJsonString(dynEvent)}`;
      if (dynPkg !== undefined) hdr += `,"package":${fastJsonString(dynPkg)}`;
      if (dynTraceId !== undefined) hdr += `,"traceId":${fastJsonString(dynTraceId)}`;
      if (dynSpanId !== undefined) hdr += `,"spanId":${fastJsonString(dynSpanId)}`;
      if (dynRequestId !== undefined) hdr += `,"requestId":${fastJsonString(dynRequestId)}`;
    }
    return {
      hdr,
      alsOut,
      event: dynEvent,
      pkg: dynPkg,
      traceId: dynTraceId,
      spanId: dynSpanId,
      requestId: dynRequestId,
    };
  };

  const readSlotArg = (
    idx: number,
    v0: unknown,
    v1: unknown,
    v2: unknown,
    v3: unknown,
    v4: unknown,
    rest: readonly unknown[] | undefined,
  ): unknown => {
    if (rest !== undefined) return rest[idx];
    if (idx === 0) return v0;
    if (idx === 1) return v1;
    if (idx === 2) return v2;
    if (idx === 3) return v3;
    return v4;
  };

  const tryBuildHeaderJsonDirect = (
    v0: unknown,
    v1: unknown,
    v2: unknown,
    v3: unknown,
    v4: unknown,
    rest: readonly unknown[] | undefined,
  ): string | undefined => {
    if (isSingleRequestIdHeader) {
      const val = readSlotArg(requestIdSlotIndex, v0, v1, v2, v3, v4, rest);
      if (val === undefined) return "";
      if (typeof val !== "string" || val.length === 0) return undefined;
      return isCleanJsonString(val)
        ? `,"requestId":"${val}"`
        : `,"requestId":${JSON.stringify(val)}`;
    }
    if (isSingleEventHeader) {
      const val = readSlotArg(eventSlotIndex, v0, v1, v2, v3, v4, rest);
      if (val === undefined) return "";
      if (typeof val !== "string" || val.length === 0) return undefined;
      return isCleanJsonString(val) ? `,"event":"${val}"` : `,"event":${JSON.stringify(val)}`;
    }
    let ev = preEvent;
    const pk = prePkg;
    let tr = preTraceId;
    let sp = preSpanId;
    let rq = preRequestId;
    if (eventSlotIndex !== -1) {
      const val = readSlotArg(eventSlotIndex, v0, v1, v2, v3, v4, rest);
      if (val !== undefined) {
        if (typeof val !== "string" || val.length === 0) return undefined;
        ev = val;
      }
    }
    if (traceIdSlotIndex !== -1) {
      const val = readSlotArg(traceIdSlotIndex, v0, v1, v2, v3, v4, rest);
      if (val !== undefined) {
        if (typeof val !== "string" || val.length === 0) return undefined;
        tr = val;
      }
    }
    if (spanIdSlotIndex !== -1) {
      const val = readSlotArg(spanIdSlotIndex, v0, v1, v2, v3, v4, rest);
      if (val !== undefined) {
        if (typeof val !== "string" || val.length === 0) return undefined;
        sp = val;
      }
    }
    if (requestIdSlotIndex !== -1) {
      const val = readSlotArg(requestIdSlotIndex, v0, v1, v2, v3, v4, rest);
      if (val !== undefined) {
        if (typeof val !== "string" || val.length === 0) return undefined;
        rq = val;
      }
    }
    let hdr = "";
    if (ev !== undefined) hdr += `,"event":${fastJsonString(ev)}`;
    if (pk !== undefined) hdr += `,"package":${fastJsonString(pk)}`;
    if (tr !== undefined) hdr += `,"traceId":${fastJsonString(tr)}`;
    if (sp !== undefined) hdr += `,"spanId":${fastJsonString(sp)}`;
    if (rq !== undefined) hdr += `,"requestId":${fastJsonString(rq)}`;
    return hdr;
  };

  const resolveHeaderFields = (
    baseEv: string | undefined,
    basePk: string | undefined,
    baseTr: string | undefined,
    baseSp: string | undefined,
    baseRq: string | undefined,
    v0: unknown,
    v1: unknown,
    v2: unknown,
    v3: unknown,
    v4: unknown,
    rest: readonly unknown[] | undefined,
  ):
    | {
        event: string | undefined;
        pkg: string | undefined;
        traceId: string | undefined;
        spanId: string | undefined;
        requestId: string | undefined;
        hdr: string;
      }
    | undefined => {
    let ev = baseEv;
    let tr = baseTr;
    let sp = baseSp;
    let rq = baseRq;
    if (eventSlotIndex !== -1) {
      const val = readSlotArg(eventSlotIndex, v0, v1, v2, v3, v4, rest);
      if (val !== undefined) {
        if (typeof val !== "string" || val.length === 0) return undefined;
        ev = val;
      }
    }
    if (traceIdSlotIndex !== -1) {
      const val = readSlotArg(traceIdSlotIndex, v0, v1, v2, v3, v4, rest);
      if (val !== undefined) {
        if (typeof val !== "string" || val.length === 0) return undefined;
        tr = val;
      }
    }
    if (spanIdSlotIndex !== -1) {
      const val = readSlotArg(spanIdSlotIndex, v0, v1, v2, v3, v4, rest);
      if (val !== undefined) {
        if (typeof val !== "string" || val.length === 0) return undefined;
        sp = val;
      }
    }
    if (requestIdSlotIndex !== -1) {
      const val = readSlotArg(requestIdSlotIndex, v0, v1, v2, v3, v4, rest);
      if (val !== undefined) {
        if (typeof val !== "string" || val.length === 0) return undefined;
        rq = val;
      }
    }
    let hdr = "";
    if (ev !== undefined) hdr += `,"event":${fastJsonString(ev)}`;
    if (basePk !== undefined) hdr += `,"package":${fastJsonString(basePk)}`;
    if (tr !== undefined) hdr += `,"traceId":${fastJsonString(tr)}`;
    if (sp !== undefined) hdr += `,"spanId":${fastJsonString(sp)}`;
    if (rq !== undefined) hdr += `,"requestId":${fastJsonString(rq)}`;
    return { event: ev, pkg: basePk, traceId: tr, spanId: sp, requestId: rq, hdr };
  };

  return { tryBuildAlsForDirect, readSlotArg, tryBuildHeaderJsonDirect, resolveHeaderFields };
}

export type TemplateHeaders = ReturnType<typeof createTemplateHeaders>;
