import { Controller, Get, type HttpContext } from "@sunxjs/http";
import { ApiHidden, OpenApiDocs } from "./decorators.ts";
import { OpenApiExplorer } from "./explorer.ts";
import type { DocsRenderer } from "./renderer.ts";

export type DocsControllerClass = new (explorer: OpenApiExplorer) => object;

export interface DocsControllerConfig {
  readonly path: string;
  readonly jsonPath: string;
  readonly renderer: DocsRenderer | undefined;
}

/**
 * 按配置构建文档 Controller。没有 renderer 时只声明 JSON 路由；有 renderer 时
 * 再声明页面与资产路由。两种形态各自是一个完整类，不使用继承：
 * Sunx 的路由发现只读取自有原型方法，类级元数据也不沿继承链合并。
 *
 * 构造参数由 Provider 的显式 inject 提供，因此不需要 @sunxjs/transform preload。
 */
export const buildDocsController = (config: DocsControllerConfig): DocsControllerClass => {
  if (config.renderer === undefined) {
    @ApiHidden()
    @OpenApiDocs()
    @Controller("")
    class OpenApiJsonController {
      constructor(private readonly explorer: OpenApiExplorer) {}

      @Get(config.jsonPath)
      document(ctx: HttpContext): Promise<Response> {
        return this.explorer.respondJson(ctx.request);
      }
    }
    return OpenApiJsonController;
  }

  @ApiHidden()
  @OpenApiDocs()
  @Controller("")
  class OpenApiDocsController {
    constructor(private readonly explorer: OpenApiExplorer) {}

    @Get(config.jsonPath)
    document(ctx: HttpContext): Promise<Response> {
      return this.explorer.respondJson(ctx.request);
    }

    @Get(config.path)
    page(ctx: HttpContext): Promise<Response> {
      return this.explorer.respondPage(ctx.request);
    }

    @Get(`${config.path}/*`)
    asset(ctx: HttpContext): Promise<Response> {
      return this.explorer.respondAsset(ctx.request);
    }
  }
  return OpenApiDocsController;
};
