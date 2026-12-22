import type { LogContext } from "@sunxjs/core";
import { defaultTimestamp, hasOwnKeys, setProp } from "../internal.ts";
import type { ActiveLogLevel } from "../levels.ts";
import { serializeError } from "../serializers.ts";
import type { LogEntry } from "../types.ts";
import { type RootLoggerState, nonEmptyString, reportInternalError } from "./state.ts";
import { buildLogEntry } from "./context.ts";

export function emitSlowPipeline(
  state: RootLoggerState,
  staticContext: Readonly<Record<string, unknown>>,
  childContext: Readonly<Record<string, unknown>> | undefined,
  staticCleanKeys: ReadonlySet<string>,
  hasStatic: boolean,
  hasChild: boolean,
  candidate: ActiveLogLevel,
  message: string,
  errArg: unknown,
  callContext: LogContext | undefined,
  alsContext: LogContext | undefined,
  providerContext: Record<string, unknown> | undefined,
  dispatchToTransports: (entry: LogEntry) => void,
): void {
  const authTraceId =
    nonEmptyString(providerContext?.traceId) ?? nonEmptyString(alsContext?.traceId);
  const authSpanId = nonEmptyString(providerContext?.spanId) ?? nonEmptyString(alsContext?.spanId);
  const authRequestId =
    nonEmptyString(providerContext?.requestId) ?? nonEmptyString(alsContext?.requestId);

  const context: Record<string, unknown> = {};
  let hasTimestamp = false,
    rawTimestamp: unknown,
    hasLevel = false,
    rawLevel: unknown,
    hasMessage = false,
    rawMessage: unknown,
    hasError = false,
    ctxError: unknown,
    hasEvent = false,
    rawEvent: unknown,
    hasPkg = false,
    rawPkg: unknown,
    hasTraceId = false,
    rawTraceId: unknown,
    hasSpanId = false,
    rawSpanId: unknown,
    hasRequestId = false,
    rawRequestId: unknown;

  const absorb = (
    source: LogContext | undefined,
    skipRecord?: Readonly<Record<string, unknown>>,
  ): void => {
    if (!source) return;
    for (const key of Object.keys(source)) {
      const value = source[key];
      if (value === undefined) continue;
      if (skipRecord !== undefined && Object.hasOwn(skipRecord, key)) continue;
      switch (key) {
        case "timestamp":
          hasTimestamp = true;
          rawTimestamp = value;
          break;
        case "level":
          hasLevel = true;
          rawLevel = value;
          break;
        case "message":
          hasMessage = true;
          rawMessage = value;
          break;
        case "error":
          hasError = true;
          ctxError = value;
          break;
        case "event":
          hasEvent = true;
          rawEvent = value;
          break;
        case "package":
          hasPkg = true;
          rawPkg = value;
          break;
        case "traceId":
          hasTraceId = true;
          rawTraceId = value;
          break;
        case "spanId":
          hasSpanId = true;
          rawSpanId = value;
          break;
        case "requestId":
          hasRequestId = true;
          rawRequestId = value;
          break;
        default:
          setProp(context, key, value);
          break;
      }
    }
  };

  if (alsContext === undefined && providerContext === undefined) {
    if (hasStatic) absorb(staticContext);
    if (callContext !== undefined) absorb(callContext);
  } else if (!state.hasBase) {
    absorb(alsContext);
    absorb(providerContext);
    if (hasStatic) absorb(staticContext);
    if (callContext !== undefined) absorb(callContext);
  } else if (!hasChild) {
    if (hasStatic) absorb(staticContext);
    absorb(alsContext);
    absorb(providerContext);
    if (callContext !== undefined) absorb(callContext);
  } else {
    absorb(staticContext);
    absorb(alsContext, childContext);
    absorb(providerContext, childContext);
    if (callContext !== undefined) absorb(callContext);
  }

  let collisions: Record<string, unknown> | undefined;
  const recordCollision = (key: string, value: unknown): void => {
    if (collisions === undefined) collisions = {};
    collisions[key] = value;
  };

  if (hasTimestamp) recordCollision("timestamp", rawTimestamp);
  if (hasLevel) recordCollision("level", rawLevel);
  if (hasMessage) recordCollision("message", rawMessage);

  let rawError: unknown = errArg;
  if (hasError) {
    if (rawError !== undefined) recordCollision("error", ctxError);
    else rawError = ctxError;
  }

  let event: string | undefined;
  if (hasEvent) {
    const candidateEvent = nonEmptyString(rawEvent);
    if (candidateEvent !== undefined) event = candidateEvent;
    else recordCollision("event", rawEvent);
  }

  let pkg: string | undefined;
  if (hasPkg) {
    const candidatePkg = nonEmptyString(rawPkg);
    if (candidatePkg !== undefined) pkg = candidatePkg;
    else recordCollision("package", rawPkg);
  }

  const resolveCorrelation = (
    key: "traceId" | "spanId" | "requestId",
    authoritative: string | undefined,
    hadMerged: boolean,
    mergedVal: unknown,
  ): string | undefined => {
    if (authoritative !== undefined) {
      const hasCall =
        callContext !== undefined &&
        Object.hasOwn(callContext, key) &&
        callContext[key] !== undefined;
      if (hasCall) {
        const callVal = callContext[key];
        if (callVal !== authoritative) recordCollision(key, callVal);
      } else if (hasStatic && Object.hasOwn(staticContext, key)) {
        const staticVal = staticContext[key];
        if (staticVal !== authoritative) recordCollision(key, staticVal);
      }
      return authoritative;
    }
    if (!hadMerged) return undefined;
    const valid = nonEmptyString(mergedVal);
    if (valid !== undefined) return valid;
    recordCollision(key, mergedVal);
    return undefined;
  };

  const traceId = resolveCorrelation("traceId", authTraceId, hasTraceId, rawTraceId);
  const spanId = resolveCorrelation("spanId", authSpanId, hasSpanId, rawSpanId);
  const requestId = resolveCorrelation("requestId", authRequestId, hasRequestId, rawRequestId);

  let errorIsBuiltinClean = false;
  let serializedError = rawError;
  if (serializedError !== undefined) {
    const errorWasInstance = serializedError instanceof Error;
    try {
      serializedError = state.errorSerializer(serializedError);
      errorIsBuiltinClean = state.errorSerializer === serializeError && errorWasInstance;
    } catch (error) {
      reportInternalError(state, error, "serializer.error");
    }
  }

  if (state.serializers.size > 0) {
    for (const key of Object.keys(context)) {
      const serializer = state.serializers.get(key);
      if (!serializer) continue;
      try {
        setProp(context, key, serializer(context[key]));
      } catch (error) {
        reportInternalError(state, error, `serializer.${key}`);
      }
    }
    if (collisions !== undefined) {
      for (const key of Object.keys(collisions)) {
        const serializer = state.serializers.get(key);
        if (!serializer) continue;
        try {
          collisions[key] = serializer(collisions[key]);
        } catch (error) {
          reportInternalError(state, error, `serializer.${key}`);
        }
      }
    }
  }

  let timestamp: string;
  try {
    timestamp = state.timestamp();
  } catch (error) {
    reportInternalError(state, error, "timestamp");
    timestamp = defaultTimestamp();
  }

  const normalizedMessage = typeof message === "string" ? message : String(message);
  let finalEntry: LogEntry;

  if (state.filters.length === 0) {
    const sanitizedContext =
      staticCleanKeys.size > 0 && hasStatic
        ? state.sanitizer.sanitizeRecord(context, staticContext, staticCleanKeys)
        : state.sanitizer.sanitizeRecord(context);
    const sanitizedCollisions =
      collisions !== undefined ? state.sanitizer.sanitizeRecord(collisions) : undefined;
    const sanitizedError =
      serializedError !== undefined
        ? errorIsBuiltinClean && state.sanitizer.isCleanSerializedError(serializedError)
          ? serializedError
          : state.sanitizer.sanitizeValue(serializedError, "error")
        : undefined;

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
      sanitizedContext,
      sanitizedCollisions !== undefined && hasOwnKeys(sanitizedCollisions)
        ? sanitizedCollisions
        : undefined,
    );
  } else {
    let entry = buildLogEntry(
      timestamp,
      candidate,
      normalizedMessage,
      event,
      pkg,
      traceId,
      spanId,
      requestId,
      serializedError,
      context,
      collisions,
    );

    for (let i = 0; i < state.filters.length; i++) {
      const filter = state.filters[i]!;
      try {
        const nextEntry = filter(entry);
        if (nextEntry === undefined) return;
        entry = nextEntry;
      } catch (error) {
        reportInternalError(state, error, `filter[${i}]`);
      }
    }

    const sanitizedContext = state.sanitizer.sanitizeRecord(entry.context);
    const sanitizedCollisions =
      entry.collisions !== undefined ? state.sanitizer.sanitizeRecord(entry.collisions) : undefined;
    const sanitizedError =
      entry.error !== undefined ? state.sanitizer.sanitizeValue(entry.error, "error") : undefined;

    finalEntry = buildLogEntry(
      entry.timestamp,
      entry.level,
      entry.message,
      entry.event,
      entry.package,
      entry.traceId,
      entry.spanId,
      entry.requestId,
      sanitizedError,
      sanitizedContext,
      sanitizedCollisions !== undefined && hasOwnKeys(sanitizedCollisions)
        ? sanitizedCollisions
        : undefined,
    );
  }

  dispatchToTransports(finalEntry);
}
