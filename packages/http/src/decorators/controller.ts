// @sunxjs/transform-ignore
import "../routing/discovery.ts";
import { HttpDefinitionError } from "../errors/index.ts";
import {
  assertControllerTimeout,
  assertMwArray,
  compileFilterRules,
  markController,
  unshiftClassMiddleware,
  type ControllerBaseOptions,
  type ControllerOptions,
} from "./metadata.ts";
import { isArray, isObject, isString } from "@sunxjs/core/internal";

type ControllerDecorator = <T extends abstract new (...args: never[]) => object>(
  t: T,
  _c?: ClassDecoratorContext,
) => T;

export function Controller(prefix?: string): ControllerDecorator;
export function Controller(options: ControllerOptions): ControllerDecorator;
export function Controller(
  prefix: string,
  options: Omit<ControllerOptions, "prefix" | "path">,
): ControllerDecorator;
export function Controller(
  prefixOrOptions: string | ControllerOptions = "",
  extra?: Omit<ControllerOptions, "prefix" | "path">,
): ControllerDecorator {
  const isObj = (v: unknown) => isObject(v) && !isArray(v);
  let prefix: string;
  let opts: ControllerBaseOptions | undefined;
  if (isString(prefixOrOptions)) {
    prefix = prefixOrOptions;
    if (extra !== undefined) {
      if (!isObj(extra))
        throw new HttpDefinitionError("@Controller() options must be a plain object.");
      if ("prefix" in extra || "path" in extra) {
        throw new HttpDefinitionError(
          "@Controller(prefix, options) cannot specify prefix or path in options.",
        );
      }
      opts = extra;
    }
  } else {
    if (!isObj(prefixOrOptions))
      throw new HttpDefinitionError("@Controller() options must be a plain object.");
    if (extra !== undefined)
      throw new HttpDefinitionError("@Controller(options) does not accept a second argument.");
    if (prefixOrOptions.prefix !== undefined && prefixOrOptions.path !== undefined) {
      throw new HttpDefinitionError(
        '@Controller() options cannot specify both "prefix" and "path".',
      );
    }
    const raw = prefixOrOptions.prefix ?? prefixOrOptions.path ?? "";
    if (!isString(raw))
      throw new HttpDefinitionError("@Controller() prefix/path must be a string.");
    prefix = raw;
    opts = prefixOrOptions;
  }
  assertMwArray(opts?.middleware);
  const timeout = assertControllerTimeout(opts?.timeout);
  const includes = compileFilterRules(opts?.includes, "includes");
  const excludes = compileFilterRules(opts?.excludes, "excludes");
  const mw = opts?.middleware;
  return <T extends abstract new (...args: never[]) => object>(
    target: T,
    _context?: ClassDecoratorContext,
  ): T => {
    markController(target, prefix, excludes, includes, timeout);
    if (mw !== undefined) unshiftClassMiddleware(target, mw);
    return target;
  };
}
