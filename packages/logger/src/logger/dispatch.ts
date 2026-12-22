import { fastJsonString, fastJsonValue } from "../formats/json.ts";
import {
  DEFAULT_JSON_FORMAT_BRAND,
  defaultTimestamp,
  getCachedTimestampJsonPrefix,
  INTERNAL_DIRECT_WRITE,
  INTERNAL_DIRECT_WRITE_RAW,
  INTERNAL_SYNC_RAW_WRITER,
  INTERNAL_TRANSPORT_EOL,
} from "../internal.ts";
import { isLevelEnabled, LOG_LEVEL_WEIGHTS, type ActiveLogLevel } from "../levels.ts";
import type { LogEntry, LogFormat } from "../types.ts";
import {
  type DirectWriteTransport,
  type DirectWriteRawTransport,
  type RootLoggerState,
  reportInternalError,
} from "./state.ts";
import { tryDirectSerializeErrorToJson } from "./serialize.ts";
import type { StaticContext } from "./static-context.ts";

export function createDispatch(state: RootLoggerState, fields: StaticContext) {
  const { isDefaultTimestamp, useBuiltinErrorSerializer, staticFullJson, canZeroDynamicFast } =
    fields;
  // 单传输器 + 内置 jsonFormat + 支持直写钩子 -> 启用零 LogEntry / 零 MergeBox 的单趟融合直写快速路径。
  const singleTransport = state.transports.length === 1 ? state.transports[0]! : undefined;
  const singleFormatter =
    singleTransport !== undefined ? (singleTransport.format ?? state.defaultFormat) : undefined;
  const hasDefaultJsonFormat =
    singleFormatter !== undefined &&
    (singleFormatter as unknown as Record<symbol, unknown>)[DEFAULT_JSON_FORMAT_BRAND] !==
      undefined;
  const hasDirectWrite =
    singleTransport !== undefined &&
    typeof (singleTransport as unknown as Record<symbol, unknown>)[INTERNAL_DIRECT_WRITE] ===
      "function";
  const directTransport: DirectWriteTransport | undefined =
    canZeroDynamicFast && hasDefaultJsonFormat && hasDirectWrite
      ? (singleTransport as DirectWriteTransport)
      : undefined;
  const hasDirectWriteRaw =
    directTransport !== undefined &&
    typeof (directTransport as unknown as Record<symbol, unknown>)[INTERNAL_DIRECT_WRITE_RAW] ===
      "function";
  const directRawTransport: DirectWriteRawTransport | undefined = hasDirectWriteRaw
    ? (directTransport as DirectWriteRawTransport)
    : undefined;
  const directEol =
    directRawTransport !== undefined ? directRawTransport[INTERNAL_TRANSPORT_EOL] : "";
  const directCloseEol = `}${directEol}`;
  const staticFullCloseEol = `${staticFullJson}${directCloseEol}`;
  const quoteStaticFullCloseEol = `"${staticFullCloseEol}`;
  const directTransportMinWeight =
    directTransport !== undefined && directTransport.level !== undefined
      ? LOG_LEVEL_WEIGHTS[directTransport.level]
      : 0;
  const readTimestamp = (): string => {
    if (isDefaultTimestamp) return defaultTimestamp();
    try {
      return state.timestamp();
    } catch (error) {
      reportInternalError(state, error, "timestamp");
      return defaultTimestamp();
    }
  };

  const readJsonTimestampPrefix = (level: ActiveLogLevel): string => {
    if (isDefaultTimestamp) return getCachedTimestampJsonPrefix(level);
    let ts: string;
    try {
      ts = state.timestamp();
    } catch (error) {
      reportInternalError(state, error, "timestamp");
      ts = defaultTimestamp();
    }
    return `{"timestamp":${fastJsonString(ts)},"level":"${level}","message":`;
  };

  const serializeAndCleanError = (rawError: unknown): unknown => {
    if (rawError === undefined) return undefined;
    let errorIsBuiltinClean = false;
    let serializedError: unknown = rawError;
    const errorWasInstance = serializedError instanceof Error;
    try {
      serializedError = state.errorSerializer(serializedError);
      errorIsBuiltinClean = useBuiltinErrorSerializer && errorWasInstance;
    } catch (error) {
      reportInternalError(state, error, "serializer.error");
    }
    if (serializedError === undefined) return undefined;
    return errorIsBuiltinClean && state.sanitizer.isCleanSerializedError(serializedError)
      ? serializedError
      : state.sanitizer.sanitizeValue(serializedError, "error");
  };

  const dispatchDirect = (
    transport: DirectWriteTransport,
    formatted: string,
    level: ActiveLogLevel,
  ): void => {
    try {
      const result = transport[INTERNAL_DIRECT_WRITE](formatted, level);
      if (result && typeof (result as PromiseLike<void>).then === "function") {
        void Promise.resolve(result).catch((error) => {
          reportInternalError(state, error, `transport.${transport.name ?? 0}.write`);
        });
      }
    } catch (error) {
      reportInternalError(state, error, `transport.${transport.name ?? 0}.write`);
    }
  };

  const syncRawWriter: ((lineWithEol: string, level: ActiveLogLevel) => void) | undefined =
    directRawTransport !== undefined
      ? ((directRawTransport as unknown as Record<symbol, unknown>)[INTERNAL_SYNC_RAW_WRITER] as
          ((lineWithEol: string, level: ActiveLogLevel) => void) | undefined)
      : undefined;

  const dispatchDirectRaw =
    syncRawWriter !== undefined
      ? (_transport: DirectWriteRawTransport, lineWithEol: string, level: ActiveLogLevel): void => {
          try {
            syncRawWriter(lineWithEol, level);
          } catch (error) {
            reportInternalError(state, error, `transport.${directRawTransport!.name ?? 0}.write`);
          }
        }
      : (transport: DirectWriteRawTransport, lineWithEol: string, level: ActiveLogLevel): void => {
          try {
            const result = transport[INTERNAL_DIRECT_WRITE_RAW](lineWithEol, level);
            if (result && typeof (result as PromiseLike<void>).then === "function") {
              void Promise.resolve(result).catch((error) => {
                reportInternalError(state, error, `transport.${transport.name ?? 0}.write`);
              });
            }
          } catch (error) {
            reportInternalError(state, error, `transport.${transport.name ?? 0}.write`);
          }
        };

  const dispatchToTransports = (finalEntry: LogEntry): void => {
    const transports = state.transports;
    const len = transports.length;
    if (len === 1) {
      const t0 = transports[0]!;
      if (t0.level !== undefined && !isLevelEnabled(finalEntry.level, t0.level)) return;
      const formatter = t0.format ?? state.defaultFormat;
      let formatted: string;
      try {
        formatted = formatter(finalEntry);
      } catch (error) {
        reportInternalError(state, error, `format(${t0.name ?? 0})`);
        return;
      }
      try {
        const result = t0.write(formatted, finalEntry);
        if (result && typeof (result as PromiseLike<void>).then === "function") {
          void Promise.resolve(result).catch((error) => {
            reportInternalError(state, error, `transport.${t0.name ?? 0}.write`);
          });
        }
      } catch (error) {
        reportInternalError(state, error, `transport.${t0.name ?? 0}.write`);
      }
      return;
    }

    let formatCache: Map<LogFormat, string> | undefined;
    for (let i = 0; i < len; i++) {
      const transport = transports[i]!;
      if (transport.level !== undefined && !isLevelEnabled(finalEntry.level, transport.level)) {
        continue;
      }
      const formatter = transport.format ?? state.defaultFormat;
      let formatted: string;
      try {
        if (!formatCache) formatCache = new Map();
        const cached = formatCache.get(formatter);
        if (cached !== undefined) {
          formatted = cached;
        } else {
          formatted = formatter(finalEntry);
          formatCache.set(formatter, formatted);
        }
      } catch (error) {
        reportInternalError(state, error, `format(${transport.name ?? i})`);
        continue;
      }
      try {
        const result = transport.write(formatted, finalEntry);
        if (result && typeof (result as PromiseLike<void>).then === "function") {
          void Promise.resolve(result).catch((error) => {
            reportInternalError(state, error, `transport.${transport.name ?? i}.write`);
          });
        }
      } catch (error) {
        reportInternalError(state, error, `transport.${transport.name ?? i}.write`);
      }
    }
  };

  const emitDirectLine = (
    transport: DirectWriteTransport,
    candidate: ActiveLogLevel,
    lineNoEol: string,
  ): void => {
    if (directRawTransport !== undefined) {
      dispatchDirectRaw(directRawTransport, `${lineNoEol}${directEol}`, candidate);
    } else {
      dispatchDirect(transport, lineNoEol, candidate);
    }
  };

  const serializeTemplateError = (errVal: unknown): string => {
    if (errVal === undefined) return "";
    if (useBuiltinErrorSerializer) {
      const directErr = tryDirectSerializeErrorToJson(errVal, state.sanitizer);
      if (directErr !== undefined) return directErr;
    }
    const cleanedErr = serializeAndCleanError(errVal);
    if (cleanedErr === undefined) return "";
    const s = fastJsonValue(cleanedErr);
    return s !== undefined ? `,"error":${s}` : "";
  };

  const singleTransportMinWeight =
    singleTransport !== undefined && singleTransport.level !== undefined
      ? LOG_LEVEL_WEIGHTS[singleTransport.level]
      : 0;

  return {
    singleTransport,
    hasDefaultJsonFormat,
    directTransport,
    directRawTransport,
    directCloseEol,
    staticFullCloseEol,
    quoteStaticFullCloseEol,
    directTransportMinWeight,
    readTimestamp,
    readJsonTimestampPrefix,
    serializeAndCleanError,
    dispatchDirect,
    dispatchDirectRaw,
    dispatchToTransports,
    emitDirectLine,
    serializeTemplateError,
    singleTransportMinWeight,
  };
}
