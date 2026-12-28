import { expect, test } from "bun:test";
import { transformSource } from "@sunxjs/transform";
import { createPricingApp, PricingService } from "../src/index.ts";

test("zero-annotation constructor DI works via @sunxjs/transform/preload", async () => {
  const app = createPricingApp();
  await app.init();
  try {
    expect(app.get(PricingService).quote("PRO", 3)).toBe(597);
    expect(app.get(PricingService).quote("BASIC", 2)).toBe(98);
  } finally {
    await app.close();
  }
});

test("transformSource injects static DI metadata for build-time compilation", () => {
  const out = transformSource(
    `class Repo {}\nclass Svc { constructor(private readonly r: Repo) {} }`,
    "sample.ts",
  );
  expect(out).toContain("Repo");
  expect(out).not.toBe(`class Repo {}\nclass Svc { constructor(private readonly r: Repo) {} }`);
});
