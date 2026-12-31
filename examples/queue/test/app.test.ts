import { expect, test } from "bun:test";
import { QueueManager } from "@sunxjs/queue";
import { createQueueApp } from "../src/index.ts";

test("queue enqueues and processes background jobs with MemoryQueueDriver", async () => {
  const { app, handled } = createQueueApp();
  await app.init();
  await app.start();
  try {
    const qm = app.get(QueueManager);
    await qm.queue<{ to: string }>("emails").enqueue("send", { to: "ada@example.com" });
    await qm.queue<{ to: string }>("emails").enqueue("send", { to: "grace@example.com" });
    for (let i = 0; i < 30 && handled.length < 2; i++) await Bun.sleep(10);
    expect(handled.sort()).toEqual(["ada@example.com", "grace@example.com"]);
  } finally {
    await app.close();
  }
});
