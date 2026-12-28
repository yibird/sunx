import { createApp, defineModule, Injectable } from "@sunxjs/core";
import { Cron, MemoryScheduleLock, ScheduleModule, Scheduler } from "@sunxjs/schedule";

export function createScheduleApp(lock = new MemoryScheduleLock({ ttlMs: 1000 })) {
  const runs: string[] = [];

  @Injectable()
  class ReportJobs {
    @Cron("0 * * * *", { id: "hourly-report" })
    generate() {
      runs.push("hourly-report");
    }
  }

  return {
    runs,
    app: createApp(
      defineModule({
        name: "ScheduleDemo",
        imports: [ScheduleModule.forRoot({ autoStart: false, lock })],
        providers: [ReportJobs],
      }),
    ),
  };
}

if (import.meta.main) {
  const { app, runs } = createScheduleApp();
  await app.init();
  await app.start();
  await app.get(Scheduler).trigger("hourly-report");
  console.log("Triggered runs:", runs);
  await app.close();
}
