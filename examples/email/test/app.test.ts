import { expect, test } from "bun:test";
import { Mailer } from "@sunxjs/email";
import { createEmailApp } from "../src/index.ts";

test("email renders templates with HTML escaping and delivers via MemoryEmailTransport", async () => {
  const { app, transport } = createEmailApp();
  await app.init();
  try {
    const mailer = app.get(Mailer);
    await mailer.sendTemplate(
      "welcome",
      { name: "<script>alert(1)</script>" },
      { to: "ada@example.com" },
    );
    expect(transport.outbox.length).toBe(1);
    expect(transport.outbox[0]?.message.html).toContain("&lt;script&gt;");
    expect(transport.outbox[0]?.message.html).not.toContain("<script>");
  } finally {
    await app.close();
  }
});
