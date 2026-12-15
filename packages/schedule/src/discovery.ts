import type { InjectionToken } from "@sunxjs/core";
import { scheduledMethods, type ScheduledMethod } from "./decorators.ts";
import { ScheduleDefinitionError } from "./errors.ts";

/** 为 Provider Token 生成稳定的可读诊断名称。 */
export function tokenName(token: InjectionToken<unknown>): string {
  if (typeof token === "function") return token.name || "<anonymous>";
  if (typeof token === "symbol") return token.description || token.toString();
  return token;
}

/** 沿实例原型链收集所有被调度装饰器标记的方法，并按方法名字典序稳定排序。 */
export function discoverScheduledMethods(instance: object): readonly ScheduledMethod[] {
  if (instance === null || typeof instance !== "object") {
    throw new ScheduleDefinitionError("A scheduled provider must resolve to an object.");
  }
  const found = [...scheduledMethods(Object.getPrototypeOf(instance))];
  found.sort((left, right) => (left.name < right.name ? -1 : left.name > right.name ? 1 : 0));
  return found;
}
