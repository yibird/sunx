import { createApp, defineModule, Injectable } from "@sunxjs/core";
import { Cache, CacheModule, MemoryStore } from "@sunxjs/cache";

@Injectable(Cache)
export class ProductCatalogService {
  loads = 0;
  constructor(private readonly cache: Cache) {}

  async getProduct(id: string): Promise<{ id: string; name: string }> {
    return this.cache.getOrSet(
      `product:${id}`,
      async () => {
        this.loads++;
        await Bun.sleep(5);
        return { id, name: `Item-${id}` };
      },
      { ttl: 60_000 },
    );
  }
}

export function createCacheApp() {
  const remote = new MemoryStore({ maxEntries: 500 });
  return createApp(
    defineModule({
      name: "CacheDemo",
      imports: [
        CacheModule.forRoot({
          global: true,
          local: { maxEntries: 200, defaultTtl: 10_000 },
          remote: { store: remote },
          singleflight: { enabled: true },
        }),
      ],
      providers: [ProductCatalogService],
    }),
  );
}

if (import.meta.main) {
  const app = createCacheApp();
  await app.init();
  const svc = app.get(ProductCatalogService);
  console.log(await svc.getProduct("sku-1"), await svc.getProduct("sku-1"), "loads:", svc.loads);
  await app.close();
}
