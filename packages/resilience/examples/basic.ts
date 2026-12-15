import {
  createApp,
  createLogger,
  defineModule,
  EVENT_BUS,
  Injectable,
  type EventBus,
} from "@sunxjs/core";
import {
  bulkhead,
  circuitBreaker,
  fallback,
  pipeline,
  RESILIENCE_EVENTS,
  ResilienceModule,
  ResilienceRegistry,
  retry,
  timeout,
} from "../index.ts";

const resilienceModule = ResilienceModule.forRoot({
  policies: {
    inventory: (hooks) =>
      pipeline("inventory-api")
        .use(
          fallback({
            ...hooks,
            name: "inventory-fallback",
            handler: () => ({ sku: "demo", stock: 0, degraded: true }),
          }),
          retry({
            ...hooks,
            name: "inventory-retry",
            maxAttempts: 3,
            baseDelayMs: 20,
            jitter: "full",
          }),
          circuitBreaker({
            ...hooks,
            name: "inventory-cb",
            failureThreshold: 3,
            openDurationMs: 5_000,
          }),
          bulkhead({
            ...hooks,
            name: "inventory-bh",
            maxConcurrent: 5,
            maxQueue: 10,
          }),
          timeout({
            ...hooks,
            name: "inventory-timeout",
            timeoutMs: 100,
          }),
        )
        .build(),
  },
});

@Injectable(ResilienceRegistry, EVENT_BUS)
class InventoryService {
  #calls = 0;

  constructor(
    private readonly resilience: ResilienceRegistry,
    events: EventBus,
  ) {
    events.on(RESILIENCE_EVENTS.RetryAttempted, (e) => {
      console.log("[event] retry:", e);
    });
    events.on(RESILIENCE_EVENTS.FallbackTriggered, (e) => {
      console.log("[event] fallback:", e);
    });
  }

  getStock(sku: string) {
    return this.resilience.execute("inventory", async ({ attempt }) => {
      this.#calls += 1;
      if (this.#calls === 1) {
        throw new Error(`transient error on attempt ${attempt}`);
      }
      return { sku, stock: 42, degraded: false };
    });
  }
}

const app = createApp(
  defineModule({
    name: "ResilienceExample",
    imports: [resilienceModule],
    providers: [InventoryService],
  }),
  { logger: createLogger({ level: "warn" }) },
);

await app.init();
const service = app.get(InventoryService);
console.log("result:", await service.getStock("sku-100"));
console.log("snapshots:", JSON.stringify(app.get(ResilienceRegistry).snapshots(), null, 2));
await app.close();
