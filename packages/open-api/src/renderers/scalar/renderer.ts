import type { DocsRenderer, PageOptions } from "../../renderer.ts";
import type { OpenApiDocument } from "../../types.ts";
import { resolveRendererAssets, serveRendererAsset } from "../assets.ts";
import { SCALAR_ASSETS, SCALAR_CDN, SCALAR_FILES } from "./assets.ts";
import { renderScalarPage } from "./html.ts";
import type { ScalarOptions } from "./options.ts";

/**
 * Scalar API Reference，自托管或 CDN。
 *
 * ```ts
 * renderer: new ScalarRenderer({ assets: "cdn" })
 * ```
 */
export class ScalarRenderer implements DocsRenderer {
  readonly #options: ScalarOptions;

  constructor(options: ScalarOptions = {}) {
    this.#options = options;
  }

  async page(document: OpenApiDocument, options: PageOptions): Promise<string> {
    const resolved = await resolveRendererAssets(
      this.#options.assets ?? "package",
      SCALAR_ASSETS,
      SCALAR_CDN,
      options.mountedAt,
      SCALAR_FILES,
    );
    return renderScalarPage(document, options, resolved, this.#options);
  }

  asset(name: string): Promise<Response> {
    return serveRendererAsset(this.#options.assets ?? "package", SCALAR_ASSETS, name);
  }
}
