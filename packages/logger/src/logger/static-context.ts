import { fastJsonKeyPrefix, fastJsonString, fastJsonValue } from "../formats/json.ts";
import {
  defaultTimestamp,
  EMPTY_CONTEXT,
  hasOwnKeys,
  PRE_SERIALIZED_JSON_FIELDS,
  setProp,
} from "../internal.ts";
import { serializeError } from "../serializers.ts";
import type { FastMergeBox } from "./merge.ts";
import { type RootLoggerState, nonEmptyString } from "./state.ts";

export function prepareStaticContext(
  state: RootLoggerState,
  staticContext: Readonly<Record<string, unknown>>,
  childContext: Readonly<Record<string, unknown>> | undefined,
  staticCleanKeys: ReadonlySet<string>,
) {
  // 静态上下文已在创建期预合并（base + childContext），热路径不再重复合并两份对象。
  const hasStatic = hasOwnKeys(staticContext);
  const hasChild = childContext !== undefined && hasOwnKeys(childContext);
  const staticPackage = nonEmptyString(staticContext.package);
  const canFastSanitize = state.filters.length === 0 && state.serializers.size === 0;
  const isDefaultTimestamp = state.timestamp === defaultTimestamp;
  const useBuiltinErrorSerializer = state.errorSerializer === serializeError;

  // 创建期一次性拆解静态保留字段与已脱敏静态业务键值，彻底消除每次 emit 对 staticContext 的 Object.keys 与重复清洗。
  const staticBusinessKeys: string[] = [];
  const staticBusinessVals: unknown[] = [];
  let sHasTimestamp = false,
    sRawTimestamp: unknown,
    sHasLevel = false,
    sRawLevel: unknown,
    sHasMessage = false,
    sRawMessage: unknown,
    sHasError = false,
    sCtxError: unknown,
    sHasEvent = false,
    sRawEvent: unknown,
    sHasPkg = false,
    sRawPkg: unknown,
    sHasTraceId = false,
    sRawTraceId: unknown,
    sHasSpanId = false,
    sRawSpanId: unknown,
    sHasRequestId = false,
    sRawRequestId: unknown;

  if (hasStatic) {
    for (const key of Object.keys(staticContext)) {
      const value = staticContext[key];
      if (value === undefined) continue;
      switch (key) {
        case "timestamp":
          sHasTimestamp = true;
          sRawTimestamp = value;
          break;
        case "level":
          sHasLevel = true;
          sRawLevel = value;
          break;
        case "message":
          sHasMessage = true;
          sRawMessage = value;
          break;
        case "error":
          sHasError = true;
          sCtxError = value;
          break;
        case "event":
          sHasEvent = true;
          sRawEvent = value;
          break;
        case "package":
          sHasPkg = true;
          sRawPkg = value;
          break;
        case "traceId":
          sHasTraceId = true;
          sRawTraceId = value;
          break;
        case "spanId":
          sHasSpanId = true;
          sRawSpanId = value;
          break;
        case "requestId":
          sHasRequestId = true;
          sRawRequestId = value;
          break;
        default:
          staticBusinessKeys.push(key);
          staticBusinessVals.push(
            staticCleanKeys.has(key) ? value : state.sanitizer.sanitizeField(key, value),
          );
          break;
      }
    }
  }

  const preEvent = sHasEvent ? nonEmptyString(sRawEvent) : undefined;
  const prePkg = sHasPkg ? nonEmptyString(sRawPkg) : undefined;
  const preTraceId = sHasTraceId ? nonEmptyString(sRawTraceId) : undefined;
  const preSpanId = sHasSpanId ? nonEmptyString(sRawSpanId) : undefined;
  const preRequestId = sHasRequestId ? nonEmptyString(sRawRequestId) : undefined;

  let staticHeaderJson = "";
  if (preEvent !== undefined) staticHeaderJson += `,"event":${fastJsonString(preEvent)}`;
  if (prePkg !== undefined) staticHeaderJson += `,"package":${fastJsonString(prePkg)}`;
  if (preTraceId !== undefined) staticHeaderJson += `,"traceId":${fastJsonString(preTraceId)}`;
  if (preSpanId !== undefined) staticHeaderJson += `,"spanId":${fastJsonString(preSpanId)}`;
  if (preRequestId !== undefined) {
    staticHeaderJson += `,"requestId":${fastJsonString(preRequestId)}`;
  }

  let staticBusinessJson = "";
  let staticBusinessKeySet: Set<string> | undefined;
  let preSanitizedStaticRecord: Readonly<Record<string, unknown>> = EMPTY_CONTEXT;
  if (canFastSanitize && staticBusinessKeys.length > 0) {
    const maxKeys = state.sanitizer.maxKeys;
    const limit = Math.min(staticBusinessKeys.length, maxKeys);
    const rec: Record<string, unknown> = {};
    const keySet = new Set<string>();
    for (let i = 0; i < limit; i++) {
      const k = staticBusinessKeys[i]!;
      const v = staticBusinessVals[i];
      setProp(rec, k, v);
      keySet.add(k);
      const serialized = fastJsonValue(v);
      if (serialized !== undefined) {
        staticBusinessJson += fastJsonKeyPrefix(k) + serialized;
      }
    }
    if (staticBusinessKeys.length > maxKeys) {
      const overflow = staticBusinessKeys.length - maxKeys;
      rec["...truncatedKeys"] = overflow;
      staticBusinessJson += `,"...truncatedKeys":${overflow}`;
    }
    if (staticBusinessJson.length > 0 || limit === staticBusinessKeys.length) {
      Object.defineProperty(rec, PRE_SERIALIZED_JSON_FIELDS, {
        value: staticBusinessJson,
        enumerable: false,
      });
    }
    preSanitizedStaticRecord = rec;
    staticBusinessKeySet = keySet;
  }

  const staticFullJson = staticHeaderJson + staticBusinessJson;
  const staticBusinessKeyCount = staticBusinessKeySet !== undefined ? staticBusinessKeySet.size : 0;

  // 展开前 4 个静态业务键，常见 child({ service, env }) 无需走 Set.has() 哈希查找。
  const sbkLen = staticBusinessKeyCount;
  const sbk0 = sbkLen > 0 ? staticBusinessKeys[0]! : "";
  const sbk1 = sbkLen > 1 ? staticBusinessKeys[1]! : "";
  const sbk2 = sbkLen > 2 ? staticBusinessKeys[2]! : "";
  const sbk3 = sbkLen > 3 ? staticBusinessKeys[3]! : "";
  const hasStaticKeyOverlap = (key: string): boolean => {
    if (sbkLen === 0) return false;
    if (sbkLen <= 4) {
      return (
        key === sbk0 ||
        (sbkLen > 1 && key === sbk1) ||
        (sbkLen > 2 && key === sbk2) ||
        (sbkLen > 3 && key === sbk3)
      );
    }
    return staticBusinessKeySet!.has(key);
  };

  const sHasStaticCollision =
    sHasTimestamp ||
    sHasLevel ||
    sHasMessage ||
    (sHasEvent && preEvent === undefined) ||
    (sHasPkg && prePkg === undefined) ||
    (sHasTraceId && preTraceId === undefined) ||
    (sHasSpanId && preSpanId === undefined) ||
    (sHasRequestId && preRequestId === undefined);
  const canZeroDynamicFast = canFastSanitize && !sHasStaticCollision && !sHasError;
  const applyStaticToBox = (box: FastMergeBox, maxKeys: number): void => {
    if (sHasTimestamp) {
      box.hasTimestamp = true;
      box.rawTimestamp = sRawTimestamp;
    }
    if (sHasLevel) {
      box.hasLevel = true;
      box.rawLevel = sRawLevel;
    }
    if (sHasMessage) {
      box.hasMessage = true;
      box.rawMessage = sRawMessage;
    }
    if (sHasError) {
      box.hasError = true;
      box.ctxError = sCtxError;
    }
    if (sHasEvent) {
      box.hasEvent = true;
      box.rawEvent = sRawEvent;
    }
    if (sHasPkg) {
      box.hasPkg = true;
      box.rawPkg = sRawPkg;
    }
    if (sHasTraceId) {
      box.hasTraceId = true;
      box.rawTraceId = sRawTraceId;
    }
    if (sHasSpanId) {
      box.hasSpanId = true;
      box.rawSpanId = sRawSpanId;
    }
    if (sHasRequestId) {
      box.hasRequestId = true;
      box.rawRequestId = sRawRequestId;
    }
    const sLen = staticBusinessKeys.length;
    if (sLen === 0) return;
    const target = (box.context ??= {});
    for (let i = 0; i < sLen; i++) {
      const k = staticBusinessKeys[i]!;
      if (!Object.hasOwn(target, k)) {
        if (box.keyCount >= maxKeys) {
          box.keyCount++;
          box.overflowed = true;
          continue;
        }
        box.keyCount++;
      }
      setProp(target, k, staticBusinessVals[i]);
    }
  };

  return {
    hasStatic,
    hasChild,
    staticPackage,
    canFastSanitize,
    isDefaultTimestamp,
    useBuiltinErrorSerializer,
    staticBusinessKeys,
    staticBusinessVals,
    sHasError,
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
    staticFullJson,
    staticBusinessKeyCount,
    hasStaticKeyOverlap,
    canZeroDynamicFast,
    applyStaticToBox,
  };
}

export type StaticContext = ReturnType<typeof prepareStaticContext>;
