import { createToken } from "@sunx/core";
import type { HttpModuleOptions } from "./options.ts";

/** 内部依赖注入令牌：承载 `HttpModule.forRoot()` / `forRootAsync()` 解析出的配置对象。 */
export const HTTP_OPTIONS = createToken<HttpModuleOptions>("sunx:http:options");
