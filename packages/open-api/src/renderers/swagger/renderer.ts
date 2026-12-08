import type { DocsRenderer, PageOptions } from "../../renderer.ts";
import type { OpenApiDocument } from "../../types.ts";
import { resolveRendererAssets, serveRendererAsset } from "../assets.ts";
import { SWAGGER_ASSETS, SWAGGER_CDN, SWAGGER_FILES } from "./assets.ts";
import { renderSwaggerPage } from "./html.ts";
import type { SwaggerRendererOptions } from "./options.ts";

/**
 * Swagger UI，自托管或 CDN。
 *
 * ```ts
 * renderer: new SwaggerRenderer({ docExpansion: "list" })
 * ```
 */
export class SwaggerRenderer implements DocsRenderer {
  readonly #options: SwaggerRendererOptions;

  constructor(options: SwaggerRendererOptions = {}) {
    this.#options = options;
  }

  async page(document: OpenApiDocument, options: PageOptions): Promise<string> {
    const resolved = await resolveRendererAssets(
      this.#options.assets ?? "package",
      SWAGGER_ASSETS,
      SWAGGER_CDN,
      options.mountedAt,
      SWAGGER_FILES,
    );
    return renderSwaggerPage(document, options, resolved, this.#options);
  }

  asset(name: string): Promise<Response> {
    return serveRendererAsset(this.#options.assets ?? "package", SWAGGER_ASSETS, name);
  }
}
