import { getLogContext } from "../../context.ts";
import { getCachedTimestampJsonPrefix } from "../../internal.ts";
import { TemplateMode, type TemplateRuntime, type TemplateEmitter } from "./runtime.ts";
import type { CompactSlots } from "./compact.ts";

export function createFixedEmitter(
  template: TemplateRuntime,
  slots: CompactSlots,
): TemplateEmitter {
  const { binding, emitFallback, emitEntryFast } = template;
  const { state } = template.runtime;
  const { directCloseEol, dispatchDirectRaw } = template.runtime.output;
  const { level, fixedMessage, len, preFixedMsgAndStatic, preFixedMsgStaticCloseEol, rawT } =
    template.plan;
  const { f0, f1, f2, f3, f4, emitExactDirect } = slots;
  let emitter: (...args: unknown[]) => void;
  switch (len) {
    case 0:
      emitter = () => {
        if (binding.mode === TemplateMode.Disabled) return;
        const als = state.useAsyncContext ? getLogContext() : undefined;
        if (binding.mode === TemplateMode.DirectRaw && als === undefined) {
          dispatchDirectRaw(
            rawT,
            `${getCachedTimestampJsonPrefix(level)}${preFixedMsgStaticCloseEol}`,
            level,
          );
          return;
        }
        if (binding.mode === TemplateMode.DirectRaw || binding.mode === TemplateMode.Direct) {
          emitExactDirect(
            fixedMessage,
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
          emitEntryFast(fixedMessage, als);
          return;
        }
        emitFallback(fixedMessage);
      };
      break;
    case 1:
      emitter = (v0?: unknown) => {
        if (binding.mode === TemplateMode.Disabled) return;
        const als = state.useAsyncContext ? getLogContext() : undefined;
        if (binding.mode === TemplateMode.DirectRaw && als === undefined) {
          dispatchDirectRaw(
            rawT,
            `${getCachedTimestampJsonPrefix(level)}${preFixedMsgAndStatic}${f0(v0)}${directCloseEol}`,
            level,
          );
          return;
        }
        if (binding.mode === TemplateMode.DirectRaw || binding.mode === TemplateMode.Direct) {
          emitExactDirect(
            fixedMessage,
            f0(v0),
            "",
            als,
            v0,
            undefined,
            undefined,
            undefined,
            undefined,
          );
          return;
        }
        if (binding.mode === TemplateMode.Entry) {
          emitEntryFast(fixedMessage, als, v0);
          return;
        }
        emitFallback(fixedMessage, v0);
      };
      break;
    case 2:
      emitter = (v0?: unknown, v1?: unknown) => {
        if (binding.mode === TemplateMode.Disabled) return;
        const als = state.useAsyncContext ? getLogContext() : undefined;
        if (binding.mode === TemplateMode.DirectRaw && als === undefined) {
          dispatchDirectRaw(
            rawT,
            `${getCachedTimestampJsonPrefix(level)}${preFixedMsgAndStatic}${f0(v0)}${f1(v1)}${directCloseEol}`,
            level,
          );
          return;
        }
        if (binding.mode === TemplateMode.DirectRaw || binding.mode === TemplateMode.Direct) {
          emitExactDirect(
            fixedMessage,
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
          emitEntryFast(fixedMessage, als, v0, v1);
          return;
        }
        emitFallback(fixedMessage, v0, v1);
      };
      break;
    case 3:
      emitter = (v0?: unknown, v1?: unknown, v2?: unknown) => {
        if (binding.mode === TemplateMode.Disabled) return;
        const als = state.useAsyncContext ? getLogContext() : undefined;
        if (binding.mode === TemplateMode.DirectRaw && als === undefined) {
          dispatchDirectRaw(
            rawT,
            `${getCachedTimestampJsonPrefix(level)}${preFixedMsgAndStatic}${f0(v0)}${f1(v1)}${f2(v2)}${directCloseEol}`,
            level,
          );
          return;
        }
        if (binding.mode === TemplateMode.DirectRaw || binding.mode === TemplateMode.Direct) {
          emitExactDirect(
            fixedMessage,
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
          emitEntryFast(fixedMessage, als, v0, v1, v2);
          return;
        }
        emitFallback(fixedMessage, v0, v1, v2);
      };
      break;
    case 4:
      emitter = (v0?: unknown, v1?: unknown, v2?: unknown, v3?: unknown) => {
        if (binding.mode === TemplateMode.Disabled) return;
        const als = state.useAsyncContext ? getLogContext() : undefined;
        if (binding.mode === TemplateMode.DirectRaw && als === undefined) {
          dispatchDirectRaw(
            rawT,
            `${getCachedTimestampJsonPrefix(level)}${preFixedMsgAndStatic}${f0(v0)}${f1(v1)}${f2(v2)}${f3(v3)}${directCloseEol}`,
            level,
          );
          return;
        }
        if (binding.mode === TemplateMode.DirectRaw || binding.mode === TemplateMode.Direct) {
          emitExactDirect(
            fixedMessage,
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
          emitEntryFast(fixedMessage, als, v0, v1, v2, v3);
          return;
        }
        emitFallback(fixedMessage, v0, v1, v2, v3);
      };
      break;
    default:
      emitter = (v0?: unknown, v1?: unknown, v2?: unknown, v3?: unknown, v4?: unknown) => {
        if (binding.mode === TemplateMode.Disabled) return;
        const als = state.useAsyncContext ? getLogContext() : undefined;
        if (binding.mode === TemplateMode.DirectRaw && als === undefined) {
          dispatchDirectRaw(
            rawT,
            `${getCachedTimestampJsonPrefix(level)}${preFixedMsgAndStatic}${f0(v0)}${f1(v1)}${f2(v2)}${f3(v3)}${f4(v4)}${directCloseEol}`,
            level,
          );
          return;
        }
        if (binding.mode === TemplateMode.DirectRaw || binding.mode === TemplateMode.Direct) {
          emitExactDirect(
            fixedMessage,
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
          emitEntryFast(fixedMessage, als, v0, v1, v2, v3, v4);
          return;
        }
        emitFallback(fixedMessage, v0, v1, v2, v3, v4);
      };
      break;
  }
  return emitter;
}
