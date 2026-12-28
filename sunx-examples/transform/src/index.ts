import { createApp, defineModule } from "@sunxjs/core";

// No @Injectable() or static inject — metadata is inferred from TypeScript types via @sunxjs/transform!
export class PriceRepo {
  getBasePrice(sku: string): number {
    return sku === "PRO" ? 199 : 49;
  }
}

export class PricingService {
  constructor(private readonly repo: PriceRepo) {}

  quote(sku: string, seats: number): number {
    return this.repo.getBasePrice(sku) * seats;
  }
}

export function createPricingApp() {
  const mod = defineModule({
    name: "TransformPricing",
    providers: [PriceRepo, PricingService],
    exports: [PricingService],
  });
  return createApp(mod);
}

if (import.meta.main) {
  const app = createPricingApp();
  await app.init();
  console.log("PRO x 5 =", app.get(PricingService).quote("PRO", 5));
  await app.close();
}
