import { isPromiseLike } from "@sunxjs/core/internal";
import type { LogContext } from "@sunxjs/core";
import {
  fastJsonKeyPrefix,
  fastJsonString,
  fastJsonValue,
  isCleanJsonString,
} from "../../formats/json.ts";
import { getCachedTimestampJsonPrefix, setProp } from "../../internal.ts";
import type { LogEntry } from "../../types.ts";
import { reportInternalError } from "../state.ts";
import { buildLogEntry } from "../context.ts";
import type { LoggerRuntime } from "../runtime.ts";
import { writeTemplateSlotForEntry } from "./slots.ts";
import type { TemplatePlan } from "./plan.ts";
import type { TemplateHeaders } from "./headers.ts";
import type { FallbackEmitter } from "./fallback.ts";

export function createEntryEmitter(
  runtime: LoggerRuntime,
  plan: TemplatePlan,
  headers: TemplateHeaders,
  emitFallback: FallbackEmitter,
) {
  const { state } = runtime;
  const {
    isDefaultTimestamp,
    staticBusinessKeys,
    staticBusinessVals,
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
    staticBusinessJson,
    preSanitizedStaticRecord,
    staticBusinessKeyCount,
    hasStaticKeyOverlap,
  } = runtime.fields;
  const { singleTransport, readTimestamp, serializeAndCleanError } = runtime.output;
  const {
    level,
    hasFixedMessage,
    fixedMessage,
    fieldKeys,
    sanitizer,
    maxKeys,
    len,
    keyPrefixes,
    maskedFlags,
    maskedFragments,
    seenKeys,
    errorSlotIndex,
    eventSlotIndex,
    traceIdSlotIndex,
    spanIdSlotIndex,
    requestIdSlotIndex,
    businessFieldCount,
    hasHeaderSlot,
    fixedMsgPart,
  } = plan;
  const { resolveHeaderFields } = headers;
  const dispatchSingleTransport = (formatted: string, finalEntry: LogEntry): void => {
    const t0 = singleTransport!;
    try {
      const result = t0.write(formatted, finalEntry);
      if (isPromiseLike(result)) {
        void Promise.resolve(result).catch((error) => {
          reportInternalError(state, error, `transport.${t0.name ?? 0}.write`);
        });
      }
    } catch (error) {
      reportInternalError(state, error, `transport.${t0.name ?? 0}.write`);
    }
  };

  const prepareEntryWithAls = (
    alsContext: LogContext,
  ):
    | {
        event: string | undefined;
        pkg: string | undefined;
        traceId: string | undefined;
        spanId: string | undefined;
        requestId: string | undefined;
        hdr: string;
        alsJson: string;
        ctxObj: Record<string, unknown>;
      }
    | undefined => {
    let dynEvent = preEvent;
    let dynPkg = prePkg;
    let dynTraceId = preTraceId;
    let dynSpanId = preSpanId;
    let dynRequestId = preRequestId;
    let hasDynHeader = false;
    let alsJson = "";
    let keyCount = staticBusinessKeyCount + businessFieldCount;
    const ctxObj: Record<string, unknown> = {};
    if (state.hasBase && staticBusinessKeys.length > 0) {
      for (let i = 0; i < staticBusinessKeys.length; i++) {
        setProp(ctxObj, staticBusinessKeys[i]!, staticBusinessVals[i]);
      }
    }

    for (const key in alsContext) {
      if (!Object.hasOwn(alsContext, key)) continue;
      const val = alsContext[key];
      if (val === undefined) continue;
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
      const kp = fastJsonKeyPrefix(key);
      const masked = sanitizer.hasMaskRules && sanitizer.isFieldMasked(key);
      alsJson += writeTemplateSlotForEntry(
        sanitizer,
        ctxObj,
        key,
        kp,
        masked,
        masked ? kp + sanitizer.replacementJson : "",
        val,
      );
    }

    if (!state.hasBase && staticBusinessKeys.length > 0) {
      for (let i = 0; i < staticBusinessKeys.length; i++) {
        setProp(ctxObj, staticBusinessKeys[i]!, staticBusinessVals[i]);
      }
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
      event: dynEvent,
      pkg: dynPkg,
      traceId: dynTraceId,
      spanId: dynSpanId,
      requestId: dynRequestId,
      hdr,
      alsJson,
      ctxObj,
    };
  };

  const emitEntryFast = (
    msg: string,
    alsContext: LogContext | undefined,
    v0?: unknown,
    v1?: unknown,
    v2?: unknown,
    v3?: unknown,
    v4?: unknown,
    rest?: readonly unknown[],
  ): void => {
    let ev = preEvent;
    let pk = prePkg;
    let tr = preTraceId;
    let sp = preSpanId;
    let rq = preRequestId;
    let hdr = staticHeaderJson;
    let alsJson = "";
    let ctxObj: Record<string, unknown> | undefined;

    if (alsContext !== undefined) {
      const prepared = prepareEntryWithAls(alsContext);
      if (prepared === undefined) {
        emitFallback(msg, v0, v1, v2, v3, v4, rest);
        return;
      }
      ev = prepared.event;
      pk = prepared.pkg;
      tr = prepared.traceId;
      sp = prepared.spanId;
      rq = prepared.requestId;
      hdr = prepared.hdr;
      alsJson = prepared.alsJson;
      ctxObj = prepared.ctxObj;
    }

    if (hasHeaderSlot) {
      const resolved = resolveHeaderFields(ev, pk, tr, sp, rq, v0, v1, v2, v3, v4, rest);
      if (resolved === undefined) {
        emitFallback(msg, v0, v1, v2, v3, v4, rest);
        return;
      }
      ev = resolved.event;
      pk = resolved.pkg;
      tr = resolved.traceId;
      sp = resolved.spanId;
      rq = resolved.requestId;
      hdr = resolved.hdr;
    }

    let dynOut = "";
    let errVal: unknown;
    if (rest !== undefined) {
      for (let i = 0; i < len; i++) {
        const val = rest[i];
        if (val === undefined) continue;
        if (i === errorSlotIndex) {
          errVal = val;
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
        if (ctxObj === undefined) {
          ctxObj = {};
          for (let j = 0; j < staticBusinessKeys.length; j++) {
            setProp(ctxObj, staticBusinessKeys[j]!, staticBusinessVals[j]);
          }
        }
        dynOut += writeTemplateSlotForEntry(
          sanitizer,
          ctxObj,
          fieldKeys[i]!,
          keyPrefixes[i]!,
          maskedFlags[i]!,
          maskedFragments[i]!,
          val,
        );
      }
    } else {
      if (len > 0 && v0 !== undefined) {
        if (errorSlotIndex === 0) {
          errVal = v0;
        } else if (
          0 !== eventSlotIndex &&
          0 !== traceIdSlotIndex &&
          0 !== spanIdSlotIndex &&
          0 !== requestIdSlotIndex
        ) {
          if (ctxObj === undefined) {
            ctxObj = {};
            for (let j = 0; j < staticBusinessKeys.length; j++) {
              setProp(ctxObj, staticBusinessKeys[j]!, staticBusinessVals[j]);
            }
          }
          dynOut += writeTemplateSlotForEntry(
            sanitizer,
            ctxObj,
            fieldKeys[0]!,
            keyPrefixes[0]!,
            maskedFlags[0]!,
            maskedFragments[0]!,
            v0,
          );
        }
      }
      if (len > 1 && v1 !== undefined) {
        if (errorSlotIndex === 1) {
          errVal = v1;
        } else if (
          1 !== eventSlotIndex &&
          1 !== traceIdSlotIndex &&
          1 !== spanIdSlotIndex &&
          1 !== requestIdSlotIndex
        ) {
          if (ctxObj === undefined) {
            ctxObj = {};
            for (let j = 0; j < staticBusinessKeys.length; j++) {
              setProp(ctxObj, staticBusinessKeys[j]!, staticBusinessVals[j]);
            }
          }
          dynOut += writeTemplateSlotForEntry(
            sanitizer,
            ctxObj,
            fieldKeys[1]!,
            keyPrefixes[1]!,
            maskedFlags[1]!,
            maskedFragments[1]!,
            v1,
          );
        }
      }
      if (len > 2 && v2 !== undefined) {
        if (errorSlotIndex === 2) {
          errVal = v2;
        } else if (
          2 !== eventSlotIndex &&
          2 !== traceIdSlotIndex &&
          2 !== spanIdSlotIndex &&
          2 !== requestIdSlotIndex
        ) {
          if (ctxObj === undefined) {
            ctxObj = {};
            for (let j = 0; j < staticBusinessKeys.length; j++) {
              setProp(ctxObj, staticBusinessKeys[j]!, staticBusinessVals[j]);
            }
          }
          dynOut += writeTemplateSlotForEntry(
            sanitizer,
            ctxObj,
            fieldKeys[2]!,
            keyPrefixes[2]!,
            maskedFlags[2]!,
            maskedFragments[2]!,
            v2,
          );
        }
      }
      if (len > 3 && v3 !== undefined) {
        if (errorSlotIndex === 3) {
          errVal = v3;
        } else if (
          3 !== eventSlotIndex &&
          3 !== traceIdSlotIndex &&
          3 !== spanIdSlotIndex &&
          3 !== requestIdSlotIndex
        ) {
          if (ctxObj === undefined) {
            ctxObj = {};
            for (let j = 0; j < staticBusinessKeys.length; j++) {
              setProp(ctxObj, staticBusinessKeys[j]!, staticBusinessVals[j]);
            }
          }
          dynOut += writeTemplateSlotForEntry(
            sanitizer,
            ctxObj,
            fieldKeys[3]!,
            keyPrefixes[3]!,
            maskedFlags[3]!,
            maskedFragments[3]!,
            v3,
          );
        }
      }
      if (len > 4 && v4 !== undefined) {
        if (errorSlotIndex === 4) {
          errVal = v4;
        } else if (
          4 !== eventSlotIndex &&
          4 !== traceIdSlotIndex &&
          4 !== spanIdSlotIndex &&
          4 !== requestIdSlotIndex
        ) {
          if (ctxObj === undefined) {
            ctxObj = {};
            for (let j = 0; j < staticBusinessKeys.length; j++) {
              setProp(ctxObj, staticBusinessKeys[j]!, staticBusinessVals[j]);
            }
          }
          dynOut += writeTemplateSlotForEntry(
            sanitizer,
            ctxObj,
            fieldKeys[4]!,
            keyPrefixes[4]!,
            maskedFlags[4]!,
            maskedFragments[4]!,
            v4,
          );
        }
      }
    }

    const finalCtx = ctxObj ?? preSanitizedStaticRecord;
    const sanitizedError = errVal !== undefined ? serializeAndCleanError(errVal) : undefined;
    let errJson = "";
    if (sanitizedError !== undefined) {
      const s = fastJsonValue(sanitizedError);
      if (s !== undefined) errJson = `,"error":${s}`;
    }
    const ts = readTimestamp();
    const tsPrefix = isDefaultTimestamp
      ? getCachedTimestampJsonPrefix(level)
      : `{"timestamp":${fastJsonString(ts)},"level":"${level}","message":`;
    const normMsg = hasFixedMessage ? fixedMessage : typeof msg === "string" ? msg : String(msg);
    const msgPart = hasFixedMessage
      ? fixedMsgPart
      : isCleanJsonString(normMsg)
        ? `"${normMsg}"`
        : JSON.stringify(normMsg);
    const bodyFields = state.hasBase
      ? `${staticBusinessJson}${alsJson}${dynOut}`
      : `${alsJson}${staticBusinessJson}${dynOut}`;
    const formatted = `${tsPrefix}${msgPart}${hdr}${bodyFields}${errJson}}`;
    const entry = buildLogEntry(
      ts,
      level,
      normMsg,
      ev,
      pk,
      tr,
      sp,
      rq,
      sanitizedError,
      finalCtx,
      undefined,
    );
    dispatchSingleTransport(formatted, entry);
  };

  return emitEntryFast;
}
