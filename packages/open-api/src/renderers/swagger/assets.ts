import type { AssetPackage } from "../../assets.ts";
import type { CdnAssets, PackageFiles } from "../assets.ts";

export const SWAGGER_ASSETS: AssetPackage = Object.freeze({
  name: "swagger-ui-dist",
  files: Object.freeze({
    "swagger-ui-bundle.js": "text/javascript; charset=utf-8",
    "swagger-ui.css": "text/css; charset=utf-8",
    "swagger-ui.css.map": "application/json; charset=utf-8",
    "favicon-32x32.png": "image/png",
  }),
});

export const SWAGGER_FILES: PackageFiles = Object.freeze({
  scripts: Object.freeze(["swagger-ui-bundle.js"]),
  styles: Object.freeze(["swagger-ui.css"]),
  favicon: "favicon-32x32.png",
});

export const SWAGGER_CDN: CdnAssets = Object.freeze({
  scripts: Object.freeze([
    "https://cdn.jsdelivr.net/npm/swagger-ui-dist@5.32.14/swagger-ui-bundle.js",
  ]),
  styles: Object.freeze(["https://cdn.jsdelivr.net/npm/swagger-ui-dist@5.32.14/swagger-ui.css"]),
  favicon: "https://cdn.jsdelivr.net/npm/swagger-ui-dist@5.32.14/favicon-32x32.png",
});
