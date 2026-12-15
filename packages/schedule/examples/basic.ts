import { createApp, createLogger, defineModule, Injectable } from "@sunxjs/core";
import {
  Cron,
  Interval,
  Once,
  ScheduleModule,
  Scheduler,
  type ScheduleTaskContext,
} from "@sunxjs/schedule";

@Injectable()
class MailService {
  #sent = 0;

  get sent(): number {
    return this.#sent;
  }

  async send(subject: string): Promise<void> {
    this.#sent++;
    console.log(`[mail] ${subject}`);
  }
}

@Injectable(MailService)
class MaintenanceJobs {
  constructor(private readonly mail: MailService) {}

  @Once(1_000, { id: "example.warmup", description: "启动后预热" })
  async warmup(context: ScheduleTaskContext): Promise<void> {
    if (context.signal.aborted) return;
    await this.mail.send("warmup finished");
  }

  @Interval(10_000, { id: "example.heartbeat", overlap: "skip" })
  async heartbeat(): Promise<void> {
    await this.mail.send("heartbeat");
  }

  @Cron("0 3 * * *", {
    id: "example.daily-report",
    timezone: "UTC",
    timeout: 5_000,
  })
  async dailyReport(context: ScheduleTaskContext): Promise<void> {
    if (context.signal.aborted) return;
    await this.mail.send(`daily report for ${context.runId.slice(0, 8)}`);
  }
}

const jobsModule = defineModule({
  name: "Jobs",
  providers: [MailService, MaintenanceJobs],
  exports: [MailService, MaintenanceJobs],
});

const scheduleModule = ScheduleModule.forRoot({
  timezone: "UTC",
  // 扫描已在应用图中的业务模块，注册其中的 @Cron / @Interval / @Once Provider。
  modules: [jobsModule],
  shutdown: {
    timeout: 5_000,
    abortRunning: true,
  },
});

const app = createApp(
  { name: "Example", imports: [jobsModule, scheduleModule] },
  { logger: createLogger() },
);

try {
  await app.init();
  await app.start();

  const scheduler = app.get(Scheduler);
  const mail = app.get(MailService);

  console.log(
    "registered:",
    scheduler.list().map((entry) => `${entry.definition.id} (${entry.status})`),
  );

  const dynamic = scheduler.add(
    {
      id: "example.tenant-sync",
      kind: "interval",
      milliseconds: 60_000,
      overlap: "skip",
      timeout: 10_000,
      description: "运行期注册的租户任务",
    },
    async ({ signal }) => {
      if (signal.aborted) return;
      await mail.send("tenant sync");
    },
  );

  console.log("dynamic trigger:", await scheduler.trigger(dynamic.definition.id));

  // 等待 @Once(1000) 自动执行完成。
  await Bun.sleep(1_500);
  console.log("warmup status:", scheduler.get("example.warmup")?.status);
  console.log("manual daily report:", await scheduler.trigger("example.daily-report"));
  console.log("manual heartbeat:", await scheduler.trigger("example.heartbeat"));
  console.log("mails sent:", mail.sent);

  scheduler.remove(dynamic.definition.id);
} finally {
  try {
    await app.stop();
  } catch {
    /* not running after a startup failure */
  }
  await app.close();
}
