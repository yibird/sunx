import type { LogContext } from "@sunxjs/core";
import { LoggerConfigurationError } from "../../errors.ts";
import { hasOwnKeys } from "../../internal.ts";
import type { ActiveLogLevel } from "../../levels.ts";
import type { LogTemplateFieldSpec, LogTemplateFieldType, StructuredLogger } from "../../types.ts";
import { REBIND_METHODS, registerRebindable, type Rebindable } from "../state.ts";
import type { LoggerRuntime } from "../runtime.ts";
import type { LogEmitter } from "../methods.ts";
import { isValidTemplateFieldType } from "./slots.ts";
import { createTemplatePlan } from "./plan.ts";
import { createTemplateRuntime, type TemplateRuntime, type TemplateEmitter } from "./runtime.ts";
import { prepareCompactSlots } from "./compact.ts";
import { createFixedEmitter } from "./fixed.ts";
import { createDynamicEmitter } from "./dynamic.ts";
import { createReservedEmitter } from "./reserved.ts";
import { createVariadicEmitter } from "./variadic.ts";

/** 编译时选择固定参数或可变参数路径，运行时只读取当前绑定的输出模式。 */
function selectEmitter(template: TemplateRuntime): TemplateEmitter {
  const { len, hasFixedMessage, hasHeaderSlot } = template.plan;
  if (len > 5) return createVariadicEmitter(template);
  const slots = prepareCompactSlots(template);
  if (slots.hasErrSlot || hasHeaderSlot) return createReservedEmitter(template, slots);
  return hasFixedMessage
    ? createFixedEmitter(template, slots)
    : createDynamicEmitter(template, slots);
}

export function createTemplateCompiler(
  runtime: LoggerRuntime,
  emit: LogEmitter,
  createChild: (fields: LogContext) => StructuredLogger,
) {
  const { state } = runtime;
  const compileTemplate = (
    level: ActiveLogLevel,
    messageOrFields: string | readonly LogTemplateFieldSpec[],
    maybeFields?: readonly LogTemplateFieldSpec[] | LogContext,
    maybeStaticFields?: LogContext,
  ): ((...args: unknown[]) => void) => {
    if (level !== "debug" && level !== "info" && level !== "warn" && level !== "error") {
      throw new LoggerConfigurationError(
        `Invalid template level "${String(level)}"; expected debug, info, warn or error.`,
      );
    }

    const hasFixedMessage = typeof messageOrFields === "string";
    const fixedMessage = hasFixedMessage ? messageOrFields : "";
    const rawFields = hasFixedMessage ? maybeFields : messageOrFields;
    const staticFields = (hasFixedMessage ? maybeStaticFields : maybeFields) as
      LogContext | undefined;

    if (!Array.isArray(rawFields)) {
      throw new LoggerConfigurationError("Template fields must be an array of field specs.");
    }
    const fieldKeys: string[] = new Array(rawFields.length);
    const fieldTypes: LogTemplateFieldType[] = new Array(rawFields.length);
    const normalizedSpecs: LogTemplateFieldSpec[] = new Array(rawFields.length);
    for (let i = 0; i < rawFields.length; i++) {
      const spec = rawFields[i];
      if (typeof spec === "string") {
        fieldKeys[i] = spec;
        fieldTypes[i] = "unknown";
        normalizedSpecs[i] = spec;
      } else if (
        Array.isArray(spec) &&
        spec.length === 2 &&
        typeof spec[0] === "string" &&
        isValidTemplateFieldType(spec[1])
      ) {
        fieldKeys[i] = spec[0];
        fieldTypes[i] = spec[1];
        normalizedSpecs[i] = [spec[0], spec[1]];
      } else {
        throw new LoggerConfigurationError(
          `Template field at index ${i} must be a string or [key, type] tuple.`,
        );
      }
    }

    if (
      staticFields !== undefined &&
      staticFields !== null &&
      typeof staticFields === "object" &&
      hasOwnKeys(staticFields)
    ) {
      const child = createChild(staticFields);
      if (hasFixedMessage) {
        return child.template(level, fixedMessage, normalizedSpecs);
      }
      return child.template(level, normalizedSpecs) as (...args: unknown[]) => void;
    }

    const plan = createTemplatePlan(
      runtime,
      level,
      hasFixedMessage,
      fixedMessage,
      fieldKeys,
      fieldTypes,
    );
    const template = createTemplateRuntime(runtime, plan, emit);
    const { rebindTemplate } = template;
    const emitter = selectEmitter(template);
    Object.defineProperty(emitter, REBIND_METHODS, {
      value: rebindTemplate,
      enumerable: false,
    });
    registerRebindable(state, emitter as unknown as Rebindable);
    rebindTemplate();
    return emitter;
  };
  return compileTemplate;
}
