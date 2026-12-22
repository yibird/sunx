import { describe, test } from "bun:test";
import { createLogger } from "@sunxjs/core";
import { LogEmailTransport, MemoryEmailTransport } from "../index.ts";
import { verifyEmailTransportContract } from "../src/testing/contracts.ts";
import { ResendEmailTransport } from "../src/transports/resend.ts";
import { SmtpEmailTransport, type SmtpTransporterLike } from "../src/transports/smtp/index.ts";
import { WebhookEmailTransport } from "../src/transports/webhook.ts";

describe("EmailTransport contract suite", () => {
  test("MemoryEmailTransport satisfies contract (with sendBatch, verify, close)", async () => {
    const transport = new MemoryEmailTransport();
    await verifyEmailTransportContract(transport, {
      sendBatch: true,
      verify: true,
      close: true,
    });
  });

  test("LogEmailTransport satisfies contract (with verify)", async () => {
    const transport = new LogEmailTransport({
      logger: createLogger({ level: "silent" }),
    });
    await verifyEmailTransportContract(transport, {
      verify: true,
    });
  });

  test("ResendEmailTransport (mock fetch) satisfies contract (with sendBatch)", async () => {
    let seq = 0;
    const transport = new ResendEmailTransport({
      apiKey: "re_contract_test_key",
      fetch: async (input, init) => {
        const url = String(input);
        if (url.endsWith("/emails/batch")) {
          const items = JSON.parse(String(init?.body)) as unknown[];
          return new Response(
            JSON.stringify({
              data: items.map(() => ({ id: `re_batch_${++seq}` })),
            }),
            { status: 200, headers: { "Content-Type": "application/json" } },
          );
        }
        return new Response(JSON.stringify({ id: `re_single_${++seq}` }), {
          status: 200,
          headers: { "Content-Type": "application/json" },
        });
      },
    });
    await verifyEmailTransportContract(transport, {
      sendBatch: true,
    });
  });

  test("WebhookEmailTransport (mock fetch) satisfies contract", async () => {
    let seq = 0;
    const transport = new WebhookEmailTransport({
      url: "https://gateway.example.test/emails",
      fetch: async () =>
        new Response(JSON.stringify({ id: `whk_contract_${++seq}` }), {
          status: 200,
          headers: { "Content-Type": "application/json" },
        }),
    });
    await verifyEmailTransportContract(transport);
  });

  test("SmtpEmailTransport (mock transporter) satisfies contract (with verify, close)", async () => {
    let seq = 0;
    const fakeTransporter: SmtpTransporterLike = {
      async sendMail(mailOptions) {
        return {
          messageId: `<smtp-contract-${++seq}@example.test>`,
          accepted: [...mailOptions.to, ...(mailOptions.cc ?? []), ...(mailOptions.bcc ?? [])].map(
            (entry) => {
              const match = /<([^<>]+)>/.exec(entry);
              return match?.[1] ?? entry;
            },
          ),
          response: "250 OK",
        };
      },
      async verify() {
        return true;
      },
      async close() {},
    };

    const transport = new SmtpEmailTransport({
      createTransport: () => fakeTransporter,
    });
    await verifyEmailTransportContract(transport, {
      verify: true,
      close: true,
    });
  });
});
