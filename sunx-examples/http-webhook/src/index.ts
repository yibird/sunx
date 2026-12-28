import { defineModule } from "@sunxjs/core";
import { defineController, HttpFactory, HttpModule } from "@sunxjs/http";
import { getWebhook, signWebhookPayload, webhook } from "@sunxjs/http-webhook";

export { signWebhookPayload };
export const WEBHOOK_SECRET = "whsec_sunx_demo_secret_2026";

export function createApp() {
  const Ctrl = defineController({ name: "HookCtrl", path: "/" }, (r) => {
    r.post("/hooks/events", (ctx) => ({
      verified: getWebhook(ctx)?.verified ?? false,
      payload: getWebhook(ctx)?.json() ?? null,
    }));
  });
  return HttpFactory.create(
    defineModule({
      name: "WebhookDemo",
      imports: [
        HttpModule.forRoot({
          logRoutes: false,
          banner: false,
          session: false,
          middleware: [webhook({ secret: WEBHOOK_SECRET, preset: "stripe" })],
        }),
      ],
      providers: [Ctrl],
    }),
    { logger: false },
  );
}
if (import.meta.main) {
  console.log("Run bun test to verify signed webhook payloads.");
}
