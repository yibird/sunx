import { getLogContext } from "../../context.ts";
import { isCleanJsonString } from "../../formats/json.ts";
import { getCachedTimestampJsonPrefix, getCachedTimestampJsonPrefixQ } from "../../internal.ts";
import { TemplateMode, type TemplateRuntime, type TemplateEmitter } from "./runtime.ts";
import type { CompactSlots } from "./compact.ts";

export function createDynamicEmitter(
  template: TemplateRuntime,
  slots: CompactSlots,
): TemplateEmitter {
  const { binding, emitFallback, emitEntryFast } = template;
  const { state } = template.runtime;
  const { staticFullJson } = template.runtime.fields;
  const { directCloseEol, staticFullCloseEol, quoteStaticFullCloseEol, dispatchDirectRaw } =
    template.runtime.output;
  const { level, len, quoteStaticFull, rawT } = template.plan;
  const { f0, f1, f2, f3, f4, emitExactDirect } = slots;
  let emitter: (...args: unknown[]) => void;
  switch (len) {
    case 0:
      emitter = (msg: unknown) => {
        if (binding.mode === TemplateMode.Disabled) return;
        const msgStr = typeof msg === "string" ? msg : String(msg);
        const als = state.useAsyncContext ? getLogContext() : undefined;
        if (binding.mode === TemplateMode.DirectRaw && als === undefined) {
          const line = isCleanJsonString(msgStr)
            ? `${getCachedTimestampJsonPrefixQ(level)}${msgStr}${quoteStaticFullCloseEol}`
            : `${getCachedTimestampJsonPrefix(level)}${JSON.stringify(msgStr)}${staticFullCloseEol}`;
          dispatchDirectRaw(rawT, line, level);
          return;
        }
        if (binding.mode === TemplateMode.DirectRaw || binding.mode === TemplateMode.Direct) {
          emitExactDirect(
            msgStr,
            "",
            "",
            als,
            undefined,
            undefined,
            undefined,
            undefined,
            undefined,
          );
          return;
        }
        if (binding.mode === TemplateMode.Entry) {
          emitEntryFast(msgStr, als);
          return;
        }
        emitFallback(msgStr);
      };
      break;
    case 1:
      emitter = (msg: unknown, v0?: unknown) => {
        if (binding.mode === TemplateMode.Disabled) return;
        const msgStr = typeof msg === "string" ? msg : String(msg);
        const als = state.useAsyncContext ? getLogContext() : undefined;
        if (binding.mode === TemplateMode.DirectRaw && als === undefined) {
          const line = isCleanJsonString(msgStr)
            ? `${getCachedTimestampJsonPrefixQ(level)}${msgStr}${quoteStaticFull}${f0(v0)}${directCloseEol}`
            : `${getCachedTimestampJsonPrefix(level)}${JSON.stringify(msgStr)}${staticFullJson}${f0(v0)}${directCloseEol}`;
          dispatchDirectRaw(rawT, line, level);
          return;
        }
        if (binding.mode === TemplateMode.DirectRaw || binding.mode === TemplateMode.Direct) {
          emitExactDirect(msgStr, f0(v0), "", als, v0, undefined, undefined, undefined, undefined);
          return;
        }
        if (binding.mode === TemplateMode.Entry) {
          emitEntryFast(msgStr, als, v0);
          return;
        }
        emitFallback(msgStr, v0);
      };
      break;
    case 2:
      emitter = (msg: unknown, v0?: unknown, v1?: unknown) => {
        if (binding.mode === TemplateMode.Disabled) return;
        const msgStr = typeof msg === "string" ? msg : String(msg);
        const als = state.useAsyncContext ? getLogContext() : undefined;
        if (binding.mode === TemplateMode.DirectRaw && als === undefined) {
          const line = isCleanJsonString(msgStr)
            ? `${getCachedTimestampJsonPrefixQ(level)}${msgStr}${quoteStaticFull}${f0(v0)}${f1(v1)}${directCloseEol}`
            : `${getCachedTimestampJsonPrefix(level)}${JSON.stringify(msgStr)}${staticFullJson}${f0(v0)}${f1(v1)}${directCloseEol}`;
          dispatchDirectRaw(rawT, line, level);
          return;
        }
        if (binding.mode === TemplateMode.DirectRaw || binding.mode === TemplateMode.Direct) {
          emitExactDirect(
            msgStr,
            `${f0(v0)}${f1(v1)}`,
            "",
            als,
            v0,
            v1,
            undefined,
            undefined,
            undefined,
          );
          return;
        }
        if (binding.mode === TemplateMode.Entry) {
          emitEntryFast(msgStr, als, v0, v1);
          return;
        }
        emitFallback(msgStr, v0, v1);
      };
      break;
    case 3:
      emitter = (msg: unknown, v0?: unknown, v1?: unknown, v2?: unknown) => {
        if (binding.mode === TemplateMode.Disabled) return;
        const msgStr = typeof msg === "string" ? msg : String(msg);
        const als = state.useAsyncContext ? getLogContext() : undefined;
        if (binding.mode === TemplateMode.DirectRaw && als === undefined) {
          const line = isCleanJsonString(msgStr)
            ? `${getCachedTimestampJsonPrefixQ(level)}${msgStr}${quoteStaticFull}${f0(v0)}${f1(v1)}${f2(v2)}${directCloseEol}`
            : `${getCachedTimestampJsonPrefix(level)}${JSON.stringify(msgStr)}${staticFullJson}${f0(v0)}${f1(v1)}${f2(v2)}${directCloseEol}`;
          dispatchDirectRaw(rawT, line, level);
          return;
        }
        if (binding.mode === TemplateMode.DirectRaw || binding.mode === TemplateMode.Direct) {
          emitExactDirect(
            msgStr,
            `${f0(v0)}${f1(v1)}${f2(v2)}`,
            "",
            als,
            v0,
            v1,
            v2,
            undefined,
            undefined,
          );
          return;
        }
        if (binding.mode === TemplateMode.Entry) {
          emitEntryFast(msgStr, als, v0, v1, v2);
          return;
        }
        emitFallback(msgStr, v0, v1, v2);
      };
      break;
    case 4:
      emitter = (msg: unknown, v0?: unknown, v1?: unknown, v2?: unknown, v3?: unknown) => {
        if (binding.mode === TemplateMode.Disabled) return;
        const msgStr = typeof msg === "string" ? msg : String(msg);
        const als = state.useAsyncContext ? getLogContext() : undefined;
        if (binding.mode === TemplateMode.DirectRaw && als === undefined) {
          const line = isCleanJsonString(msgStr)
            ? `${getCachedTimestampJsonPrefixQ(level)}${msgStr}${quoteStaticFull}${f0(v0)}${f1(v1)}${f2(v2)}${f3(v3)}${directCloseEol}`
            : `${getCachedTimestampJsonPrefix(level)}${JSON.stringify(msgStr)}${staticFullJson}${f0(v0)}${f1(v1)}${f2(v2)}${f3(v3)}${directCloseEol}`;
          dispatchDirectRaw(rawT, line, level);
          return;
        }
        if (binding.mode === TemplateMode.DirectRaw || binding.mode === TemplateMode.Direct) {
          emitExactDirect(
            msgStr,
            `${f0(v0)}${f1(v1)}${f2(v2)}${f3(v3)}`,
            "",
            als,
            v0,
            v1,
            v2,
            v3,
            undefined,
          );
          return;
        }
        if (binding.mode === TemplateMode.Entry) {
          emitEntryFast(msgStr, als, v0, v1, v2, v3);
          return;
        }
        emitFallback(msgStr, v0, v1, v2, v3);
      };
      break;
    default:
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
          const line = isCleanJsonString(msgStr)
            ? `${getCachedTimestampJsonPrefixQ(level)}${msgStr}${quoteStaticFull}${f0(v0)}${f1(v1)}${f2(v2)}${f3(v3)}${f4(v4)}${directCloseEol}`
            : `${getCachedTimestampJsonPrefix(level)}${JSON.stringify(msgStr)}${staticFullJson}${f0(v0)}${f1(v1)}${f2(v2)}${f3(v3)}${f4(v4)}${directCloseEol}`;
          dispatchDirectRaw(rawT, line, level);
          return;
        }
        if (binding.mode === TemplateMode.DirectRaw || binding.mode === TemplateMode.Direct) {
          emitExactDirect(
            msgStr,
            `${f0(v0)}${f1(v1)}${f2(v2)}${f3(v3)}${f4(v4)}`,
            "",
            als,
            v0,
            v1,
            v2,
            v3,
            v4,
          );
          return;
        }
        if (binding.mode === TemplateMode.Entry) {
          emitEntryFast(msgStr, als, v0, v1, v2, v3, v4);
          return;
        }
        emitFallback(msgStr, v0, v1, v2, v3, v4);
      };
      break;
  }
  return emitter;
}
