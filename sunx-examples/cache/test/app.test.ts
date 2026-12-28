import { expect, test } from "bun:test";
import { createCacheApp, ProductCatalogService } from "../src/index.ts";

test("cache deduplicates concurrent misses via singleflight and hits L1 on repeat", async () => {
  const app = createCacheApp();
  await app.init();
  try {
    const svc = app.get(ProductCatalogService);
    const results = await Promise.all([
      svc.getProduct("p-1"),
      svc.getProduct("p-1"),
      svc.getProduct("p-1"),
    ]);
    expect(svc.loads).toBe(1);
    expect(results[0]).toEqual({ id: "p-1", name: "Item-p-1" });
    expect(await svc.getProduct("p-1")).toEqual({ id: "p-1", name: "Item-p-1" });
    expect(svc.loads).toBe(1);
  } finally {
    await app.close();
  }
});
