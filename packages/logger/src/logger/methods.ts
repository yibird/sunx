import type { LogContext } from "@sunxjs/core";
import { getLogContext } from "../context.ts";
import { isCleanJsonString } from "../formats/json.ts";
import {
  EMPTY_CONTEXT,
  getCachedTimestampJsonPrefix,
  getCachedTimestampJsonPrefixQ,
} from "../internal.ts";
import { LOG_LEVEL_WEIGHTS, type ActiveLogLevel } from "../levels.ts";
import type { LogEntry } from "../types.ts";
import { nonEmptyString } from "./state.ts";
import { buildLogEntry, evaluateProviders } from "./context.ts";
import {
  acquireMergeBox,
  releaseMergeBox,
  absorbDynamicSanitized,
  recordFastCollision,
  resolveFastCorrelationField,
} from "./merge.ts";
import { emitSlowPipeline } from "./pipeline.ts";
import type { LoggerRuntime } from "./runtime.ts";
import { createFusedEmitter } from "./fused-json.ts";

export function createLogMethods(runtime: LoggerRuntime) {
  const tryFusedJsonEmit = createFusedEmitter(runtime);
  const {
    state,
    staticContext,
    childContext,
    staticCleanKeys,
    levels,
    thresholdFor,
    syncLevelCache,
  } = runtime;
  const {
    hasStatic,
    hasChild,
    staticPackage,
    canFastSanitize,
    isDefaultTimestamp,
    preEvent,
    prePkg,
    preTraceId,
    preSpanId,
    preRequestId,
    preSanitizedStaticRecord,
    canZeroDynamicFast,
    applyStaticToBox,
  } = runtime.fields;
  const {
    directTransport,
    directRawTransport,
    staticFullCloseEol,
    quoteStaticFullCloseEol,
    directTransportMinWeight,
    readTimestamp,
    serializeAndCleanError,
    dispatchDirectRaw,
    dispatchToTransports,
  } = runtime.output;
  const emit = (
    candidate: ActiveLogLevel,
    candidateWeight: number,
    message: string,
    errArg: unknown,
    callContext?: LogContext,
  ): void => {
    if (levels.hasPackageLevels && callContext !== undefined && callContext.package !== undefined) {
      if (state.transports.length === 0 || candidateWeight < state.minTransportWeight) return;
      const effectivePkg = nonEmptyString(callContext.package) ?? staticPackage;
      if (candidateWeight < LOG_LEVEL_WEIGHTS[thresholdFor(effectivePkg)]) return;
    }

    const alsContext = state.useAsyncContext ? getLogContext() : undefined;
    const providerContext =
      state.contextProviders.length > 0 ? evaluateProviders(state) : undefined;

    if (directTransport !== undefined && providerContext === undefined) {
      if (candidateWeight < directTransportMinWeight) return;
      if (tryFusedJsonEmit(directTransport, candidate, message, errArg, callContext, alsContext)) {
        return;
      }
    }

    if (
      canZeroDynamicFast &&
      alsContext === undefined &&
      providerContext === undefined &&
      callContext === undefined
    ) {
      const timestamp = readTimestamp();
      const normalizedMessage = typeof message === "string" ? message : String(message);
      const sanitizedError = errArg !== undefined ? serializeAndCleanError(errArg) : undefined;
      dispatchToTransports(
        buildLogEntry(
          timestamp,
          candidate,
          normalizedMessage,
          preEvent,
          prePkg,
          preTraceId,
          preSpanId,
          preRequestId,
          sanitizedError,
          preSanitizedStaticRecord,
          undefined,
        ),
      );
      return;
    }

    if (!canFastSanitize) {
      emitSlowPipeline(
        state,
        staticContext,
        childContext,
        staticCleanKeys,
        hasStatic,
        hasChild,
        candidate,
        message,
        errArg,
        callContext,
        alsContext,
        providerContext,
        dispatchToTransports,
      );
      return;
    }

    const sanitizer = state.sanitizer;
    const maxKeys = sanitizer.maxKeys;
    const box = acquireMergeBox();
    let finalEntry: LogEntry;

    try {
      if (alsContext === undefined && providerContext === undefined) {
        if (hasStatic) applyStaticToBox(box, maxKeys);
        if (callContext !== undefined) {
          absorbDynamicSanitized(box, callContext, sanitizer, maxKeys);
        }
      } else if (!state.hasBase) {
        absorbDynamicSanitized(box, alsContext, sanitizer, maxKeys);
        absorbDynamicSanitized(box, providerContext, sanitizer, maxKeys);
        if (hasStatic) applyStaticToBox(box, maxKeys);
        if (callContext !== undefined) {
          absorbDynamicSanitized(box, callContext, sanitizer, maxKeys);
        }
      } else if (!hasChild) {
        if (hasStatic) applyStaticToBox(box, maxKeys);
        absorbDynamicSanitized(box, alsContext, sanitizer, maxKeys);
        absorbDynamicSanitized(box, providerContext, sanitizer, maxKeys);
        if (callContext !== undefined) {
          absorbDynamicSanitized(box, callContext, sanitizer, maxKeys);
        }
      } else {
        applyStaticToBox(box, maxKeys);
        absorbDynamicSanitized(box, alsContext, sanitizer, maxKeys, childContext);
        absorbDynamicSanitized(box, providerContext, sanitizer, maxKeys, childContext);
        if (callContext !== undefined) {
          absorbDynamicSanitized(box, callContext, sanitizer, maxKeys);
        }
      }

      if (box.overflowed && box.context !== undefined) {
        box.context["...truncatedKeys"] = box.keyCount - maxKeys;
      }

      if (box.hasTimestamp) recordFastCollision(box, sanitizer, "timestamp", box.rawTimestamp);
      if (box.hasLevel) recordFastCollision(box, sanitizer, "level", box.rawLevel);
      if (box.hasMessage) recordFastCollision(box, sanitizer, "message", box.rawMessage);

      let rawError: unknown = errArg;
      if (box.hasError) {
        if (rawError !== undefined) recordFastCollision(box, sanitizer, "error", box.ctxError);
        else rawError = box.ctxError;
      }

      let event: string | undefined;
      if (box.hasEvent) {
        const candidateEvent = nonEmptyString(box.rawEvent);
        if (candidateEvent !== undefined) event = candidateEvent;
        else recordFastCollision(box, sanitizer, "event", box.rawEvent);
      }

      let pkg: string | undefined;
      if (box.hasPkg) {
        const candidatePkg = nonEmptyString(box.rawPkg);
        if (candidatePkg !== undefined) pkg = candidatePkg;
        else recordFastCollision(box, sanitizer, "package", box.rawPkg);
      }

      const authTraceId =
        nonEmptyString(providerContext?.traceId) ?? nonEmptyString(alsContext?.traceId);
      const authSpanId =
        nonEmptyString(providerContext?.spanId) ?? nonEmptyString(alsContext?.spanId);
      const authRequestId =
        nonEmptyString(providerContext?.requestId) ?? nonEmptyString(alsContext?.requestId);

      const traceId = resolveFastCorrelationField(
        box,
        sanitizer,
        "traceId",
        authTraceId,
        box.hasTraceId,
        box.rawTraceId,
        callContext,
        hasStatic,
        staticContext,
      );
      const spanId = resolveFastCorrelationField(
        box,
        sanitizer,
        "spanId",
        authSpanId,
        box.hasSpanId,
        box.rawSpanId,
        callContext,
        hasStatic,
        staticContext,
      );
      const requestId = resolveFastCorrelationField(
        box,
        sanitizer,
        "requestId",
        authRequestId,
        box.hasRequestId,
        box.rawRequestId,
        callContext,
        hasStatic,
        staticContext,
      );

      const timestamp = readTimestamp();
      const normalizedMessage = typeof message === "string" ? message : String(message);
      const sanitizedError = rawError !== undefined ? serializeAndCleanError(rawError) : undefined;

      finalEntry = buildLogEntry(
        timestamp,
        candidate,
        normalizedMessage,
        event,
        pkg,
        traceId,
        spanId,
        requestId,
        sanitizedError,
        box.context ?? EMPTY_CONTEXT,
        box.collisions,
      );
    } finally {
      releaseMergeBox(box);
    }

    dispatchToTransports(finalEntry);
  };

  // 通用门控方法（用于多端/Filter/Serializer/packageLevels/custom format 场景）
  const gatedDebug = (message: string, context?: LogContext): void => {
    if (levels.version !== state.version) syncLevelCache();
    if (
      10 < levels.minWeight &&
      (!levels.hasPackageLevels ||
        state.closed ||
        context === undefined ||
        context.package === undefined)
    ) {
      return;
    }
    if (state.closed) return;
    emit("debug", 10, message, undefined, context);
  };

  const gatedInfo = (message: string, context?: LogContext): void => {
    if (levels.version !== state.version) syncLevelCache();
    if (
      20 < levels.minWeight &&
      (!levels.hasPackageLevels ||
        state.closed ||
        context === undefined ||
        context.package === undefined)
    ) {
      return;
    }
    if (state.closed) return;
    emit("info", 20, message, undefined, context);
  };

  const gatedWarn = (message: string, context?: LogContext): void => {
    if (levels.version !== state.version) syncLevelCache();
    if (
      30 < levels.minWeight &&
      (!levels.hasPackageLevels ||
        state.closed ||
        context === undefined ||
        context.package === undefined)
    ) {
      return;
    }
    if (state.closed) return;
    emit("warn", 30, message, undefined, context);
  };

  const gatedError = (message: string, error?: unknown, context?: LogContext): void => {
    if (levels.version !== state.version) syncLevelCache();
    if (
      40 < levels.minWeight &&
      (!levels.hasPackageLevels ||
        state.closed ||
        context === undefined ||
        context.package === undefined)
    ) {
      return;
    }
    if (state.closed) return;
    emit("error", 40, message, error, context);
  };

  // 专化零门控直写方法：绑定期间已知未关闭、无 provider、无 packageLevels 且级别启用。
  const makeFastDirect = (level: ActiveLogLevel, weight: number) => {
    const rawT = directRawTransport!;
    if (level === "error") {
      return (message: string, error?: unknown, context?: LogContext): void => {
        const als = state.useAsyncContext ? getLogContext() : undefined;
        if (
          context === undefined &&
          als === undefined &&
          error === undefined &&
          isDefaultTimestamp
        ) {
          const msgStr = typeof message === "string" ? message : String(message);
          const line = isCleanJsonString(msgStr)
            ? `${getCachedTimestampJsonPrefixQ("error")}${msgStr}${quoteStaticFullCloseEol}`
            : `${getCachedTimestampJsonPrefix("error")}${JSON.stringify(msgStr)}${staticFullCloseEol}`;
          dispatchDirectRaw(rawT, line, "error");
          return;
        }
        if (tryFusedJsonEmit(rawT, "error", message, error, context, als)) return;
        emit("error", weight, message, error, context);
      };
    }
    return (message: string, context?: LogContext): void => {
      const als = state.useAsyncContext ? getLogContext() : undefined;
      if (context === undefined && als === undefined && isDefaultTimestamp) {
        const msgStr = typeof message === "string" ? message : String(message);
        const line = isCleanJsonString(msgStr)
          ? `${getCachedTimestampJsonPrefixQ(level)}${msgStr}${quoteStaticFullCloseEol}`
          : `${getCachedTimestampJsonPrefix(level)}${JSON.stringify(msgStr)}${staticFullCloseEol}`;
        dispatchDirectRaw(rawT, line, level);
        return;
      }
      if (tryFusedJsonEmit(rawT, level, message, undefined, context, als)) return;
      emit(level, weight, message, undefined, context);
    };
  };

  const fastDirectDebug =
    directRawTransport !== undefined ? makeFastDirect("debug", 10) : gatedDebug;
  const fastDirectInfo = directRawTransport !== undefined ? makeFastDirect("info", 20) : gatedInfo;
  const fastDirectWarn = directRawTransport !== undefined ? makeFastDirect("warn", 30) : gatedWarn;
  const fastDirectError =
    directRawTransport !== undefined ? makeFastDirect("error", 40) : gatedError;

  return {
    emit,
    gatedDebug,
    gatedInfo,
    gatedWarn,
    gatedError,
    fastDirectDebug,
    fastDirectInfo,
    fastDirectWarn,
    fastDirectError,
  };
}

export type LogEmitter = ReturnType<typeof createLogMethods>["emit"];
