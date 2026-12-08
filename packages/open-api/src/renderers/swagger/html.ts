import type { PageOptions } from "../../renderer.ts";
import { readDocument, renderShell } from "../../shell.ts";
import type { OpenApiDocument } from "../../types.ts";
import type { ResolvedRendererAssets } from "../assets.ts";
import { renderSwaggerOptions, type SwaggerRendererOptions } from "./options.ts";

export const MOUNT_ELEMENT_ID = "swagger-ui";

const SWAGGER_CSS = `
:root { color-scheme: light; }
html, body { background: #fafafa; }
`;

export const renderSwaggerPage = (
  document: OpenApiDocument,
  page: PageOptions,
  assets: ResolvedRendererAssets,
  swagger: SwaggerRendererOptions = {},
): string => {
  const icon = swagger.favicon === false ? false : (swagger.favicon ?? assets.favicon ?? false);

  return renderShell(document, {
    mountId: MOUNT_ELEMENT_ID,
    jsonHref: page.jsonHref,
    warnings: page.warnings,
    css: SWAGGER_CSS,
    ...(swagger.title === undefined ? {} : { title: swagger.title }),
    icon,
    styles: assets.styles,
    scripts: assets.scripts,
    boot:
      "(function(){" +
      readDocument("spec") +
      `var options=${renderSwaggerOptions(swagger)};` +
      `options.dom_id=${JSON.stringify(`#${MOUNT_ELEMENT_ID}`)};` +
      "options.spec=spec;" +
      "options.presets=[SwaggerUIBundle.presets.apis];" +
      "window.ui=SwaggerUIBundle(options);" +
      "})();",
  });
};
