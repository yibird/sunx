import type { LogContext } from "@sunxjs/core";
import { fastJsonString, fastJsonValue, isCleanJsonString } from "../formats/json.ts";
import { getCachedTimestampJsonPrefix, getCachedTimestampJsonPrefixQ } from "../internal.ts";
import type { ActiveLogLevel } from "../levels.ts";
import type { DirectWriteTransport } from "./state.ts";
import {
  tryDirectSerializeErrorToJson,
  serializeFieldValueWithPrefix,
  inlineSanitizeAndSerializeField,
} from "./serialize.ts";
import type { LoggerRuntime } from "./runtime.ts";

export function createFusedEmitter(runtime: LoggerRuntime) {
  const { state } = runtime;
  const {
    isDefaultTimestamp,
    useBuiltinErrorSerializer,
    staticBusinessKeys,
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
    staticFullJson,
    staticBusinessKeyCount,
    hasStaticKeyOverlap,
  } = runtime.fields;
  const {
    directRawTransport,
    directCloseEol,
    staticFullCloseEol,
    quoteStaticFullCloseEol,
    readJsonTimestampPrefix,
    serializeAndCleanError,
    dispatchDirect,
    dispatchDirectRaw,
    emitDirectLine,
  } = runtime.output;
  const tryFusedJsonEmit = (
    transport: DirectWriteTransport,
    candidate: ActiveLogLevel,
    message: string,
    errArg: unknown,
    callContext: LogContext | undefined,
    alsContext: LogContext | undefined,
  ): boolean => {
    const sanitizer = state.sanitizer;
    const maxKeys = sanitizer.maxKeys;
    const keyCache = sanitizer.keyJsonCache;

    let errJson = "";
    if (errArg !== undefined) {
      if (useBuiltinErrorSerializer) {
        const directErr = tryDirectSerializeErrorToJson(errArg, sanitizer);
        if (directErr !== undefined) {
          errJson = directErr;
        } else {
          const cleanedErr = serializeAndCleanError(errArg);
          if (cleanedErr !== undefined) {
            const s = fastJsonValue(cleanedErr);
            if (s !== undefined) errJson = `,"error":${s}`;
          }
        }
      } else {
        const cleanedErr = serializeAndCleanError(errArg);
        if (cleanedErr !== undefined) {
          const s = fastJsonValue(cleanedErr);
          if (s !== undefined) errJson = `,"error":${s}`;
        }
      }
    }

    // Sub-path A: 无动态上下文、无 ALS
    if (callContext === undefined && alsContext === undefined) {
      if (directRawTransport !== undefined && isDefaultTimestamp && errJson.length === 0) {
        const msgStr = typeof message === "string" ? message : String(message);
        const line = isCleanJsonString(msgStr)
          ? `${getCachedTimestampJsonPrefixQ(candidate)}${msgStr}${quoteStaticFullCloseEol}`
          : `${getCachedTimestampJsonPrefix(candidate)}${JSON.stringify(msgStr)}${staticFullCloseEol}`;
        dispatchDirectRaw(directRawTransport, line, candidate);
        return true;
      }
      const msgStr = typeof message === "string" ? message : String(message);
      const line = `${readJsonTimestampPrefix(candidate)}${isCleanJsonString(msgStr) ? `"${msgStr}"` : JSON.stringify(msgStr)}${staticFullJson}${errJson}}`;
      emitDirectLine(transport, candidate, line);
      return true;
    }

    // Sub-path B: 仅 callContext、无 ALS
    if (alsContext === undefined && callContext !== undefined) {
      let dynEvent = preEvent;
      let dynPkg = prePkg;
      let dynTraceId = preTraceId;
      let dynSpanId = preSpanId;
      let dynRequestId = preRequestId;
      let hasDynHeader = false;
      let dynOut = "";
      let keyCount = staticBusinessKeyCount;
      // 静态上下文已截断时回退标准合并路径以保持 ...truncatedKeys 计数精确。
      if (staticBusinessKeys.length > maxKeys) return false;

      for (const key in callContext) {
        if (!Object.hasOwn(callContext, key)) continue;
        const val = callContext[key];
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
                return false;
              case "event":
                if (sHasEvent || typeof val !== "string" || val.length === 0) return false;
                dynEvent = val;
                hasDynHeader = true;
                continue;
              case "package":
                if (sHasPkg || typeof val !== "string" || val.length === 0) return false;
                dynPkg = val;
                hasDynHeader = true;
                continue;
              case "traceId":
                if (sHasTraceId || typeof val !== "string" || val.length === 0) return false;
                dynTraceId = val;
                hasDynHeader = true;
                continue;
              case "spanId":
                if (sHasSpanId || typeof val !== "string" || val.length === 0) return false;
                dynSpanId = val;
                hasDynHeader = true;
                continue;
              case "requestId":
                if (sHasRequestId || typeof val !== "string" || val.length === 0) return false;
                dynRequestId = val;
                hasDynHeader = true;
                continue;
            }
          }
          if (hasStaticKeyOverlap(key)) return false;
          keyCount++;
          if (keyCount > maxKeys) return false;
          if (kEntry.charCodeAt(kEntry.length - 1) !== 58) {
            dynOut += kEntry;
            continue;
          }
          const part = serializeFieldValueWithPrefix(sanitizer, key, kEntry, val);
          if (part !== undefined) dynOut += part;
          continue;
        }

        if (key.length >= 5 && key.length <= 9) {
          switch (key) {
            case "timestamp":
            case "level":
            case "message":
            case "error":
              return false;
            case "event":
              if (sHasEvent || typeof val !== "string" || val.length === 0) return false;
              dynEvent = val;
              hasDynHeader = true;
              continue;
            case "package":
              if (sHasPkg || typeof val !== "string" || val.length === 0) return false;
              dynPkg = val;
              hasDynHeader = true;
              continue;
            case "traceId":
              if (sHasTraceId || typeof val !== "string" || val.length === 0) return false;
              dynTraceId = val;
              hasDynHeader = true;
              continue;
            case "spanId":
              if (sHasSpanId || typeof val !== "string" || val.length === 0) return false;
              dynSpanId = val;
              hasDynHeader = true;
              continue;
            case "requestId":
              if (sHasRequestId || typeof val !== "string" || val.length === 0) return false;
              dynRequestId = val;
              hasDynHeader = true;
              continue;
          }
        }
        if (hasStaticKeyOverlap(key)) return false;
        keyCount++;
        if (keyCount > maxKeys) return false;
        const part = inlineSanitizeAndSerializeField(sanitizer, key, val);
        if (part !== undefined) dynOut += part;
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
      const msgStr = typeof message === "string" ? message : String(message);
      const msgPart = isCleanJsonString(msgStr) ? `"${msgStr}"` : JSON.stringify(msgStr);
      if (directRawTransport !== undefined) {
        const line = `${readJsonTimestampPrefix(candidate)}${msgPart}${hdr}${staticBusinessJson}${dynOut}${errJson}${directCloseEol}`;
        dispatchDirectRaw(directRawTransport, line, candidate);
      } else {
        const line = `${readJsonTimestampPrefix(candidate)}${msgPart}${hdr}${staticBusinessJson}${dynOut}${errJson}}`;
        dispatchDirect(transport, line, candidate);
      }
      return true;
    }

    // Sub-path C: 存在 ALS 上下文（无 providerContext）；仅在无键冲突/无覆盖时单趟融合，否则回退标准路径。
    if (alsContext !== undefined) {
      if (staticBusinessKeys.length > maxKeys) return false;
      let dynEvent = preEvent;
      let dynPkg = prePkg;
      let dynTraceId = preTraceId;
      let dynSpanId = preSpanId;
      let dynRequestId = preRequestId;
      let hasDynHeader = false;
      let dynOut = "";
      let keyCount = staticBusinessKeyCount;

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
                return false;
              case "event":
                if (sHasEvent || typeof val !== "string" || val.length === 0) return false;
                dynEvent = val;
                hasDynHeader = true;
                continue;
              case "package":
                if (sHasPkg || typeof val !== "string" || val.length === 0) return false;
                dynPkg = val;
                hasDynHeader = true;
                continue;
              case "traceId":
                if (sHasTraceId || typeof val !== "string" || val.length === 0) return false;
                dynTraceId = val;
                hasDynHeader = true;
                continue;
              case "spanId":
                if (sHasSpanId || typeof val !== "string" || val.length === 0) return false;
                dynSpanId = val;
                hasDynHeader = true;
                continue;
              case "requestId":
                if (sHasRequestId || typeof val !== "string" || val.length === 0) return false;
                dynRequestId = val;
                hasDynHeader = true;
                continue;
            }
          }
          if (hasStaticKeyOverlap(key)) return false;
          if (callContext !== undefined && Object.hasOwn(callContext, key)) return false;
          keyCount++;
          if (keyCount > maxKeys) return false;
          if (kEntry.charCodeAt(kEntry.length - 1) !== 58) {
            dynOut += kEntry;
            continue;
          }
          const part = serializeFieldValueWithPrefix(sanitizer, key, kEntry, val);
          if (part !== undefined) dynOut += part;
          continue;
        }
        if (key.length >= 5 && key.length <= 9) {
          switch (key) {
            case "timestamp":
            case "level":
            case "message":
            case "error":
              return false;
            case "event":
              if (sHasEvent || typeof val !== "string" || val.length === 0) return false;
              dynEvent = val;
              hasDynHeader = true;
              continue;
            case "package":
              if (sHasPkg || typeof val !== "string" || val.length === 0) return false;
              dynPkg = val;
              hasDynHeader = true;
              continue;
            case "traceId":
              if (sHasTraceId || typeof val !== "string" || val.length === 0) return false;
              dynTraceId = val;
              hasDynHeader = true;
              continue;
            case "spanId":
              if (sHasSpanId || typeof val !== "string" || val.length === 0) return false;
              dynSpanId = val;
              hasDynHeader = true;
              continue;
            case "requestId":
              if (sHasRequestId || typeof val !== "string" || val.length === 0) return false;
              dynRequestId = val;
              hasDynHeader = true;
              continue;
          }
        }
        if (hasStaticKeyOverlap(key)) return false;
        if (callContext !== undefined && Object.hasOwn(callContext, key)) return false;
        keyCount++;
        if (keyCount > maxKeys) return false;
        const part = inlineSanitizeAndSerializeField(sanitizer, key, val);
        if (part !== undefined) dynOut += part;
      }

      if (callContext !== undefined) {
        for (const key in callContext) {
          if (!Object.hasOwn(callContext, key)) continue;
          const val = callContext[key];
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
                  return false;
                case "event":
                  if (dynEvent !== undefined || typeof val !== "string" || val.length === 0) {
                    return false;
                  }
                  dynEvent = val;
                  hasDynHeader = true;
                  continue;
                case "package":
                  if (dynPkg !== undefined || typeof val !== "string" || val.length === 0) {
                    return false;
                  }
                  dynPkg = val;
                  hasDynHeader = true;
                  continue;
                case "traceId":
                  if (dynTraceId !== undefined || typeof val !== "string" || val.length === 0) {
                    return false;
                  }
                  dynTraceId = val;
                  hasDynHeader = true;
                  continue;
                case "spanId":
                  if (dynSpanId !== undefined || typeof val !== "string" || val.length === 0) {
                    return false;
                  }
                  dynSpanId = val;
                  hasDynHeader = true;
                  continue;
                case "requestId":
                  if (dynRequestId !== undefined || typeof val !== "string" || val.length === 0) {
                    return false;
                  }
                  dynRequestId = val;
                  hasDynHeader = true;
                  continue;
              }
            }
            if (hasStaticKeyOverlap(key)) return false;
            keyCount++;
            if (keyCount > maxKeys) return false;
            if (kEntry.charCodeAt(kEntry.length - 1) !== 58) {
              dynOut += kEntry;
              continue;
            }
            const part = serializeFieldValueWithPrefix(sanitizer, key, kEntry, val);
            if (part !== undefined) dynOut += part;
            continue;
          }
          if (key.length >= 5 && key.length <= 9) {
            switch (key) {
              case "timestamp":
              case "level":
              case "message":
              case "error":
                return false;
              case "event":
                if (dynEvent !== undefined || typeof val !== "string" || val.length === 0) {
                  return false;
                }
                dynEvent = val;
                hasDynHeader = true;
                continue;
              case "package":
                if (dynPkg !== undefined || typeof val !== "string" || val.length === 0) {
                  return false;
                }
                dynPkg = val;
                hasDynHeader = true;
                continue;
              case "traceId":
                if (dynTraceId !== undefined || typeof val !== "string" || val.length === 0) {
                  return false;
                }
                dynTraceId = val;
                hasDynHeader = true;
                continue;
              case "spanId":
                if (dynSpanId !== undefined || typeof val !== "string" || val.length === 0) {
                  return false;
                }
                dynSpanId = val;
                hasDynHeader = true;
                continue;
              case "requestId":
                if (dynRequestId !== undefined || typeof val !== "string" || val.length === 0) {
                  return false;
                }
                dynRequestId = val;
                hasDynHeader = true;
                continue;
            }
          }
          if (hasStaticKeyOverlap(key)) return false;
          keyCount++;
          if (keyCount > maxKeys) return false;
          const part = inlineSanitizeAndSerializeField(sanitizer, key, val);
          if (part !== undefined) dynOut += part;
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
      const msgStr = typeof message === "string" ? message : String(message);
      const msgPart = isCleanJsonString(msgStr) ? `"${msgStr}"` : JSON.stringify(msgStr);
      if (directRawTransport !== undefined) {
        const line = `${readJsonTimestampPrefix(candidate)}${msgPart}${hdr}${staticBusinessJson}${dynOut}${errJson}${directCloseEol}`;
        dispatchDirectRaw(directRawTransport, line, candidate);
      } else {
        const line = `${readJsonTimestampPrefix(candidate)}${msgPart}${hdr}${staticBusinessJson}${dynOut}${errJson}}`;
        dispatchDirect(transport, line, candidate);
      }
      return true;
    }

    return false;
  };
  return tryFusedJsonEmit;
}
