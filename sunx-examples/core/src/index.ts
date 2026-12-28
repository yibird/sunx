import {
  Config,
  createApp,
  createToken,
  defineModule,
  Global,
  Injectable,
  loadEnvConfig,
  Module,
  retainDevResourceSync,
  type Disposable,
  type OnApplicationReady,
  type OnModuleInit,
} from "@sunxjs/core";
import { z } from "zod";

export interface AppEvents {
  "order.created": { readonly orderId: string; readonly total: number };
}

export const APP_SETTINGS = createToken<{ readonly currency: string; readonly taxRate: number }>(
  "app:settings",
);

export class AppConfig extends Config<{
  app: { name: string; port: number };
  billing: { currency: string; taxRate: number };
}> {}

@Global()
@Module({
  providers: [
    {
      provide: APP_SETTINGS,
      useFactory: (): { readonly currency: string; readonly taxRate: number } => ({
        currency: "CNY",
        taxRate: 0.06,
      }),
    },
  ],
  exports: [APP_SETTINGS],
})
export class SharedSettingsModule {}

@Injectable()
export class TaxService implements OnModuleInit {
  initialized = false;
  onModuleInit(): void {
    this.initialized = true;
  }
  withTax(amount: number, rate: number): number {
    return Number((amount * (1 + rate)).toFixed(2));
  }
}

export const REQUEST_ID = createToken<string>("request:id");

@Injectable()
export class OrderAudit implements Disposable {
  static counter = 0;
  static disposed = 0;
  readonly id: number;
  constructor() {
    this.id = ++OrderAudit.counter;
  }
  dispose(): void {
    OrderAudit.disposed++;
  }
}

@Injectable(TaxService, APP_SETTINGS)
export class OrderService implements OnApplicationReady {
  ready = false;
  constructor(
    private readonly tax: TaxService,
    private readonly settings: { readonly currency: string; readonly taxRate: number },
  ) {}

  onApplicationReady(): void {
    this.ready = true;
  }

  quote(subtotal: number): { subtotal: number; total: number; currency: string } {
    return {
      subtotal,
      total: this.tax.withTax(subtotal, this.settings.taxRate),
      currency: this.settings.currency,
    };
  }
}

export function createOrderApp() {
  const rawEnv = loadEnvConfig({
    prefix: "SUNX_DEMO_",
    coerce: true,
    source: { SUNX_DEMO_PORT: "4100", SUNX_DEMO_NAME: "sunx-core-demo" },
  });
  const envCfg = z
    .object({
      port: z.number().int().positive(),
      name: z.string().min(1),
    })
    .parse(rawEnv);

  const ordersModule = defineModule({
    name: "OrdersModule",
    providers: [
      TaxService,
      OrderService,
      { provide: OrderAudit, useClass: OrderAudit, scope: "scoped" },
      { provide: REQUEST_ID, useFactory: () => crypto.randomUUID(), scope: "transient" },
    ],
    exports: [TaxService, OrderService, OrderAudit, REQUEST_ID],
  });

  const root = defineModule({
    name: "CoreDemoRoot",
    imports: [SharedSettingsModule, ordersModule],
  });

  return {
    envCfg,
    app: createApp<Config, AppEvents>(root, {
      config: new AppConfig({
        app: { name: envCfg.name, port: envCfg.port },
        billing: { currency: "CNY", taxRate: 0.06 },
      }),
    }),
  };
}

if (import.meta.main) {
  const { app, envCfg } = createOrderApp();
  const hmrBag = retainDevResourceSync("core:demo:bag", () => ({ bootCount: 1 }));
  await app.init();
  await app.start();
  const orders = app.get(OrderService);
  console.log("Quote:", orders.quote(100), "env:", envCfg, "hmr:", hmrBag);
  console.log(
    "Graph modules:",
    app.graph().modules.map((m) => m.name),
  );
  await app.close();
}
