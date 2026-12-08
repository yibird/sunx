import type { AssetPackage } from "../../assets.ts";
import type { CdnAssets, PackageFiles } from "../assets.ts";

export const SCALAR_ASSETS: AssetPackage = Object.freeze({
  name: "@scalar/api-reference",
  directory: "dist/browser",
  files: Object.freeze({
    "standalone.js": "text/javascript; charset=utf-8",
    "standalone.js.map": "application/json; charset=utf-8",
  }),
});

export const SCALAR_FILES: PackageFiles = Object.freeze({
  scripts: Object.freeze(["standalone.js"]),
});

export const SCALAR_CDN: CdnAssets = Object.freeze({
  scripts: Object.freeze([
    "https://cdn.jsdelivr.net/npm/@scalar/api-reference@1.68.0/dist/browser/standalone.js",
  ]),
  styles: Object.freeze([]),
});
