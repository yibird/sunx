import { expect, test } from "bun:test";
import { createApp } from "../src/index.ts";

test("static serves files, handles SPA fallback, and hides dotfiles", async () => {
  const ctx = createApp();
  try {
    await using app = await ctx.app;
    expect(await (await app.inject("/assets/app.txt")).text()).toBe("hello-static");
    expect(await (await app.inject("/dashboard/settings")).text()).toBe("<h1>Sunx SPA</h1>");
    // Dotfile must NOT leak .env contents
    const envRes = await app.inject("/.env");
    expect(await envRes.text()).not.toContain("SECRET=nope");
  } finally {
    ctx.cleanup();
  }
});
