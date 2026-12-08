import type { PageOptions } from "../../renderer.ts";
import { readDocument, renderShell } from "../../shell.ts";
import type { OpenApiDocument } from "../../types.ts";
import type { ResolvedRendererAssets } from "../assets.ts";
import { renderScalarOptions, type ScalarOptions } from "./options.ts";

export const MOUNT_ELEMENT_ID = "scalar-api-reference";

/** Scalar 的 standalone 构建在加载时注入样式，因此页面没有 <link>。 */
export const renderScalarPage = (
  document: OpenApiDocument,
  page: PageOptions,
  assets: ResolvedRendererAssets,
  scalar: ScalarOptions = {},
): string => {
  const icon = scalar.favicon === false ? false : (scalar.favicon ?? assets.favicon ?? false);

  return renderShell(document, {
    mountId: MOUNT_ELEMENT_ID,
    jsonHref: page.jsonHref,
    warnings: page.warnings,
    ...(scalar.title === undefined ? {} : { title: scalar.title }),
    icon,
    ...(assets.styles.length === 0 ? {} : { styles: assets.styles }),
    scripts: assets.scripts,
    boot:
      "(function(){" +
      readDocument("content") +
      `var options=${renderScalarOptions(scalar)};` +
      "options.content=content;" +
      `Scalar.createApiReference(${JSON.stringify(`#${MOUNT_ELEMENT_ID}`)},options);` +
      "})();",
  });
};
