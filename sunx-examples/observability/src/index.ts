import { defineModule } from "@sunxjs/core";
import { defineController, HttpFactory, HttpModule } from "@sunxjs/http";
import { ObservabilityModule } from "@sunxjs/observability";
import {
  createPrometheusTelemetry,
  PROMETHEUS_CONTENT_TYPE,
} from "@sunxjs/observability/prometheus";

export function createObservabilityApp() {
  const prom = createPrometheusTelemetry({ prefix: "sunx_demo_" });
  const ApiCtrl = defineController({ name: "MetricsApiCtrl", path: "/" }, (r) => {
    r.get("/api/work", () => ({ ok: true }));
    r.get(
      "/metrics",
      () => new Response(prom.render(), { headers: { "content-type": PROMETHEUS_CONTENT_TYPE } }),
    );
  });

  return {
    prom,
    app: HttpFactory.create(
      defineModule({
        name: "ObservabilityDemo",
        imports: [
          // Note: @sunxjs/observability@0.0.5 root barrel eagerly re-exports optional peer adapters
          // (queue/schedule/http) and has no subpath for ObservabilityModule, so this example lists
          // @sunxjs/queue and @sunxjs/schedule in package.json as a documented 0.0.5 workaround.
          ObservabilityModule.forRoot(prom, { autoInstrument: true }),
          HttpModule.forRoot({ logRoutes: false, banner: false, session: false }),
        ],
        providers: [ApiCtrl],
      }),
      { logger: false },
    ),
  };
}

if (import.meta.main) {
  const { app: appP } = createObservabilityApp();
  await using app = await appP;
  await app.inject("/api/work");
  console.log(await (await app.inject("/metrics")).text());
}
