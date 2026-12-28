import { createApp, defineModule } from "@sunxjs/core";
import { EmailModule, escapeHtml, Mailer, MemoryEmailTransport } from "@sunxjs/email";

export function createEmailApp() {
  const transport = new MemoryEmailTransport();
  return {
    transport,
    app: createApp(
      defineModule({
        name: "EmailDemo",
        imports: [
          EmailModule.forRoot({
            transport,
            from: "noreply@sunx.dev",
            templates: {
              welcome: (data: { name: string }) => ({
                subject: `Welcome, ${data.name}`,
                html: `<h1>Hello ${escapeHtml(data.name)}</h1>`,
                text: `Hello ${data.name}`,
              }),
            },
          }),
        ],
      }),
    ),
  };
}

if (import.meta.main) {
  const { app, transport } = createEmailApp();
  await app.init();
  const mailer = app.get(Mailer);
  await mailer.sendTemplate("welcome", { name: "Ada" }, { to: "ada@example.com" });
  console.log("Sent:", transport.outbox.length);
  await app.close();
}
