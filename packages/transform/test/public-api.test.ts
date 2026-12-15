import { describe, expect, test } from "bun:test";
import pkg from "../package.json";
import * as rootApi from "../src/index.ts";

describe("@sunxjs/transform public API", () => {
  test("package.json exports are fixed", () => {
    expect(pkg.exports).toEqual({
      ".": { types: "./dist/index.d.ts", default: "./dist/index.js" },
      "./preload": { types: "./dist/preload.d.ts", default: "./dist/preload.js" },
    });
  });

  test("root runtime exports are fixed", () => {
    expect(Object.keys(rootApi).sort()).toEqual(["createTransformPlugin", "transformSource"]);
  });
});
