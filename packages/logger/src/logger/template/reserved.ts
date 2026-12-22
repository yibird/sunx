import { getLogContext } from "../../context.ts";
import { isCleanJsonString } from "../../formats/json.ts";
import { getCachedTimestampJsonPrefix, getCachedTimestampJsonPrefixQ } from "../../internal.ts";
import { TemplateMode, type TemplateRuntime, type TemplateEmitter } from "./runtime.ts";
import type { CompactSlots } from "./compact.ts";

export function createReservedEmitter(
  template: TemplateRuntime,
  slots: CompactSlots,
): TemplateEmitter {
  const { binding, emitFallback, emitEntryFast } = template;
  const { state } = template.runtime;
  const { staticHeaderJson, staticBusinessJson } = template.runtime.fields;
  const { directCloseEol, readJsonTimestampPrefix, dispatchDirectRaw, emitDirectLine } =
    template.runtime.output;
  const { level, hasFixedMessage, fixedMessage, len, hasHeaderSlot, fixedMsgPart, rawT, dt } =
    template.plan;
  const { tryBuildAlsForDirect, tryBuildHeaderJsonDirect, resolveHeaderFields } = template.headers;
  const { f0, f1, f2, f3, f4, hasErrSlot, emitExactDirect, readErrSlot } = slots;
  let emitter: (...args: unknown[]) => void;
  if (hasFixedMessage) {
    // 含 error 或 header 槽位（len <= 5）：无 rest 数组、无临时结果对象，并直接内联 binding.mode === TemplateMode.DirectRaw && als === undefined
    emitter = (v0?: unknown, v1?: unknown, v2?: unknown, v3?: unknown, v4?: unknown) => {
      if (binding.mode === TemplateMode.Disabled) return;
      const als = state.useAsyncContext ? getLogContext() : undefined;
      if (binding.mode === TemplateMode.DirectRaw && als === undefined) {
        const hdr = hasHeaderSlot
          ? tryBuildHeaderJsonDirect(v0, v1, v2, v3, v4, undefined)
          : staticHeaderJson;
        if (hdr === undefined) {
          emitFallback(fixedMessage, v0, v1, v2, v3, v4);
          return;
        }
        const dyn =
          len === 1
            ? f0(v0)
            : len === 2
              ? `${f0(v0)}${f1(v1)}`
              : len === 3
                ? `${f0(v0)}${f1(v1)}${f2(v2)}`
                : len === 4
                  ? `${f0(v0)}${f1(v1)}${f2(v2)}${f3(v3)}`
                  : `${f0(v0)}${f1(v1)}${f2(v2)}${f3(v3)}${f4(v4)}`;
        const errJson = hasErrSlot ? readErrSlot(v0, v1, v2, v3, v4) : "";
        dispatchDirectRaw(
          rawT,
          `${getCachedTimestampJsonPrefix(level)}${fixedMsgPart}${hdr}${staticBusinessJson}${dyn}${errJson}${directCloseEol}`,
          level,
        );
        return;
      }
      if (binding.mode === TemplateMode.DirectRaw || binding.mode === TemplateMode.Direct) {
        const dyn =
          len === 1
            ? f0(v0)
            : len === 2
              ? `${f0(v0)}${f1(v1)}`
              : len === 3
                ? `${f0(v0)}${f1(v1)}${f2(v2)}`
                : len === 4
                  ? `${f0(v0)}${f1(v1)}${f2(v2)}${f3(v3)}`
                  : `${f0(v0)}${f1(v1)}${f2(v2)}${f3(v3)}${f4(v4)}`;
        const errJson = hasErrSlot ? readErrSlot(v0, v1, v2, v3, v4) : "";
        if (!hasHeaderSlot) {
          emitExactDirect(fixedMessage, dyn, errJson, als, v0, v1, v2, v3, v4);
          return;
        }
        if (als === undefined) {
          const hdr = tryBuildHeaderJsonDirect(v0, v1, v2, v3, v4, undefined);
          if (hdr === undefined) {
            emitFallback(fixedMessage, v0, v1, v2, v3, v4);
            return;
          }
          emitDirectLine(
            dt,
            level,
            `${readJsonTimestampPrefix(level)}${fixedMsgPart}${hdr}${staticBusinessJson}${dyn}${errJson}}`,
          );
          return;
        }
        const built = tryBuildAlsForDirect(als);
        if (built === undefined) {
          emitFallback(fixedMessage, v0, v1, v2, v3, v4);
          return;
        }
        const resolved = resolveHeaderFields(
          built.event,
          built.pkg,
          built.traceId,
          built.spanId,
          built.requestId,
          v0,
          v1,
          v2,
          v3,
          v4,
          undefined,
        );
        if (resolved === undefined) {
          emitFallback(fixedMessage, v0, v1, v2, v3, v4);
          return;
        }
        const body = state.hasBase
          ? `${staticBusinessJson}${built.alsOut}${dyn}`
          : `${built.alsOut}${staticBusinessJson}${dyn}`;
        if (binding.mode === TemplateMode.DirectRaw) {
          dispatchDirectRaw(
            rawT,
            `${getCachedTimestampJsonPrefix(level)}${fixedMsgPart}${resolved.hdr}${body}${errJson}${directCloseEol}`,
            level,
          );
        } else {
          emitDirectLine(
            dt,
            level,
            `${readJsonTimestampPrefix(level)}${fixedMsgPart}${resolved.hdr}${body}${errJson}}`,
          );
        }
        return;
      }
      if (binding.mode === TemplateMode.Entry) {
        emitEntryFast(fixedMessage, als, v0, v1, v2, v3, v4);
        return;
      }
      emitFallback(fixedMessage, v0, v1, v2, v3, v4);
    };
  } else {
    emitter = (
      msg: unknown,
      v0?: unknown,
      v1?: unknown,
      v2?: unknown,
      v3?: unknown,
      v4?: unknown,
    ) => {
      if (binding.mode === TemplateMode.Disabled) return;
      const msgStr = typeof msg === "string" ? msg : String(msg);
      const als = state.useAsyncContext ? getLogContext() : undefined;
      if (binding.mode === TemplateMode.DirectRaw && als === undefined) {
        const hdr = hasHeaderSlot
          ? tryBuildHeaderJsonDirect(v0, v1, v2, v3, v4, undefined)
          : staticHeaderJson;
        if (hdr === undefined) {
          emitFallback(msgStr, v0, v1, v2, v3, v4);
          return;
        }
        const dyn =
          len === 1
            ? f0(v0)
            : len === 2
              ? `${f0(v0)}${f1(v1)}`
              : len === 3
                ? `${f0(v0)}${f1(v1)}${f2(v2)}`
                : len === 4
                  ? `${f0(v0)}${f1(v1)}${f2(v2)}${f3(v3)}`
                  : `${f0(v0)}${f1(v1)}${f2(v2)}${f3(v3)}${f4(v4)}`;
        const errJson = hasErrSlot ? readErrSlot(v0, v1, v2, v3, v4) : "";
        const line = isCleanJsonString(msgStr)
          ? `${getCachedTimestampJsonPrefixQ(level)}${msgStr}"${hdr}${staticBusinessJson}${dyn}${errJson}${directCloseEol}`
          : `${getCachedTimestampJsonPrefix(level)}${JSON.stringify(msgStr)}${hdr}${staticBusinessJson}${dyn}${errJson}${directCloseEol}`;
        dispatchDirectRaw(rawT, line, level);
        return;
      }
      if (binding.mode === TemplateMode.DirectRaw || binding.mode === TemplateMode.Direct) {
        const dyn =
          len === 1
            ? f0(v0)
            : len === 2
              ? `${f0(v0)}${f1(v1)}`
              : len === 3
                ? `${f0(v0)}${f1(v1)}${f2(v2)}`
                : len === 4
                  ? `${f0(v0)}${f1(v1)}${f2(v2)}${f3(v3)}`
                  : `${f0(v0)}${f1(v1)}${f2(v2)}${f3(v3)}${f4(v4)}`;
        const errJson = hasErrSlot ? readErrSlot(v0, v1, v2, v3, v4) : "";
        if (!hasHeaderSlot) {
          emitExactDirect(msgStr, dyn, errJson, als, v0, v1, v2, v3, v4);
          return;
        }
        const msgPart = isCleanJsonString(msgStr) ? `"${msgStr}"` : JSON.stringify(msgStr);
        if (als === undefined) {
          const hdr = tryBuildHeaderJsonDirect(v0, v1, v2, v3, v4, undefined);
          if (hdr === undefined) {
            emitFallback(msgStr, v0, v1, v2, v3, v4);
            return;
          }
          emitDirectLine(
            dt,
            level,
            `${readJsonTimestampPrefix(level)}${msgPart}${hdr}${staticBusinessJson}${dyn}${errJson}}`,
          );
          return;
        }
        const built = tryBuildAlsForDirect(als);
        if (built === undefined) {
          emitFallback(msgStr, v0, v1, v2, v3, v4);
          return;
        }
        const resolved = resolveHeaderFields(
          built.event,
          built.pkg,
          built.traceId,
          built.spanId,
          built.requestId,
          v0,
          v1,
          v2,
          v3,
          v4,
          undefined,
        );
        if (resolved === undefined) {
          emitFallback(msgStr, v0, v1, v2, v3, v4);
          return;
        }
        const body = state.hasBase
          ? `${staticBusinessJson}${built.alsOut}${dyn}`
          : `${built.alsOut}${staticBusinessJson}${dyn}`;
        if (binding.mode === TemplateMode.DirectRaw) {
          dispatchDirectRaw(
            rawT,
            `${getCachedTimestampJsonPrefix(level)}${msgPart}${resolved.hdr}${body}${errJson}${directCloseEol}`,
            level,
          );
        } else {
          emitDirectLine(
            dt,
            level,
            `${readJsonTimestampPrefix(level)}${msgPart}${resolved.hdr}${body}${errJson}}`,
          );
        }
        return;
      }
      if (binding.mode === TemplateMode.Entry) {
        emitEntryFast(msgStr, als, v0, v1, v2, v3, v4);
        return;
      }
      emitFallback(msgStr, v0, v1, v2, v3, v4);
    };
  }
  return emitter;
}
