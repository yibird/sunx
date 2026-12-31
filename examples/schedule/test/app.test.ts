import { expect, test } from "bun:test";
import { MemoryScheduleLock, Scheduler } from "@sunxjs/schedule";
import { createScheduleApp } from "../src/index.ts";

test("schedule registers @Cron job and prevents duplicate execution with shared MemoryScheduleLock", async () => {
  const lock = new MemoryScheduleLock({ ttlMs: 1000 });
  const a = createScheduleApp(lock);
  const b = createScheduleApp(lock);
  await a.app.init();
  await b.app.init();
  await a.app.start();
  await b.app.start();
  try {
    await a.app.get(Scheduler).trigger("hourly-report");
    expect(a.runs).toEqual(["hourly-report"]);

    let held = 0;
    const job = async () => {
      held++;
      await Bun.sleep(50);
    };
    a.app.get(Scheduler).add({ id: "sync", kind: "interval", milliseconds: 500 }, job);
    b.app.get(Scheduler).add({ id: "sync", kind: "interval", milliseconds: 500 }, job);
    await Promise.all([a.app.get(Scheduler).trigger("sync"), b.app.get(Scheduler).trigger("sync")]);
    expect(held).toBe(1);
  } finally {
    await a.app.close();
    await b.app.close();
  }
});
