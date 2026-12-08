import { describe, expect, test } from "bun:test";
import pkg from "../package.json";
import * as rootApi from "../src/index.ts";

describe("@sunx/transform public API", () => {
  test("package.json exports are fixed", () => {
    expect(pkg.exports).toEqual({
      ".": "./src/index.ts",
      "./preload": "./src/preload.ts",
    });
  });

  test("root runtime exports are fixed", () => {
    expect(Object.keys(rootApi).sort()).toEqual(["createTransformPlugin", "transformSource"]);
  });
});
