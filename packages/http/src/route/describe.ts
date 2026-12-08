import type { InjectionToken } from "@sunx/core";
import { HttpDefinitionError } from "../error/errors.ts";
import type { RouteInfo } from "../types.ts";
import { discoverController } from "./discovery.ts";

export interface DescribeControllerOptions {
  /** 用于诊断的模块名；不参与依赖解析。 */
  readonly moduleName?: string;
}

/**
 * 只读地读取 Controller 的路由元数据：不实例化 Controller、不调用 handler、
 * 不要求模块已经进入应用依赖图。OpenAPI、CLI 与测试工具使用它生成稳定描述。
 *
 * 只接受类 token；工厂 / 符号 / 字符串 token 无法可靠读取原型与类元数据。
 */
export function describeController(
  controller: InjectionToken<object>,
  options: DescribeControllerOptions = {},
): readonly RouteInfo[] {
  if (typeof controller !== "function" || typeof controller.prototype !== "object") {
    throw new HttpDefinitionError(
      `describeController() requires a controller class token; "${String(controller)}" is not a class.`,
    );
  }

  const instance = Object.create(controller.prototype) as object;
  const routes = discoverController(instance, {
    controllerName: controller.name || "<anonymous>",
    moduleName: options.moduleName ?? "<anonymous>",
  });
  return Object.freeze(routes.map((route) => route.info));
}
