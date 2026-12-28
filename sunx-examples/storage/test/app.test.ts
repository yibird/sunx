import { expect, test } from "bun:test";
import { StorageManager } from "@sunxjs/storage";
import { createStorageApp } from "../src/index.ts";

test("storage supports multi-disk atomic local writes, path traversal rejection, and memory disk", async () => {
  const ctx = createStorageApp();
  await ctx.app.init();
  try {
    const mgr = ctx.app.get(StorageManager);
    await mgr.disk("local").put("docs/readme.txt", "sunx-storage");
    expect(await mgr.disk("local").getText("docs/readme.txt")).toBe("sunx-storage");
    await expect(mgr.disk("local").get("../secret.txt")).rejects.toThrow();

    await mgr.disk("mem").put("tmp/data.json", '{"ok":true}');
    expect(await mgr.disk("mem").exists("tmp/data.json")).toBe(true);
  } finally {
    await ctx.app.close();
    ctx.cleanup();
  }
});
