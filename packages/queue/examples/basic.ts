import { createApp, defineModule, EVENT_BUS, Injectable, type EventBus } from "@sunxjs/core";
import {
  Process,
  Processor,
  QUEUE_EVENTS,
  QueueManager,
  QueueModule,
  UnrecoverableJobError,
  type JobContext,
} from "../index.ts";

interface EmailPayload {
  readonly to: string;
  readonly subject: string;
  readonly flaky?: boolean;
  readonly invalid?: boolean;
}

@Injectable()
class JobAuditTrail {
  readonly entries: string[] = [];
}

@Injectable()
@Processor("emails", { concurrency: 2, timeout: 5_000 })
class EmailProcessor {
  #attempts = new Map<string, number>();

  @Process("send")
  async handleSend(job: JobContext<EmailPayload>): Promise<void> {
    const audit = await job.scope.resolve(JobAuditTrail);
    const seen = (this.#attempts.get(job.id) ?? 0) + 1;
    this.#attempts.set(job.id, seen);

    if (job.data.invalid) {
      throw new UnrecoverableJobError(`Invalid email address: ${job.data.to}`);
    }
    if (job.data.flaky && seen === 1) {
      throw new Error("Temporary SMTP timeout");
    }

    audit.entries.push(`sent:${job.data.to}:attempt=${job.attempt}`);
    job.log("Email delivered", { to: job.data.to, subject: job.data.subject });
  }
}

const emailModule = defineModule({
  name: "Email",
  providers: [{ provide: JobAuditTrail, useClass: JobAuditTrail, scope: "scoped" }, EmailProcessor],
});

const queueModule = QueueModule.forRoot({
  modules: [emailModule],
  defaults: {
    maxAttempts: 3,
    backoff: { type: "exponential", delayMs: 20 },
  },
});

const app = createApp(
  defineModule({
    name: "ExampleRoot",
    imports: [emailModule, queueModule],
  }),
);

await app.init();

const events = app.get<EventBus>(EVENT_BUS);
const completed: string[] = [];
const deadLettered: string[] = [];
events.on(QUEUE_EVENTS.JobCompleted, (e: unknown) => {
  completed.push((e as { jobId: string }).jobId);
});
events.on(QUEUE_EVENTS.JobDeadLettered, (e: unknown) => {
  deadLettered.push((e as { jobId: string }).jobId);
});

await app.start();

const manager = app.get(QueueManager);
const emails = manager.queue<EmailPayload>("emails");

const okJob = await emails.enqueue("send", {
  to: "ada@example.com",
  subject: "Welcome to Sunx",
  flaky: true,
});
const badJob = await emails.enqueue("send", {
  to: "bad-address",
  subject: "Will hit DLQ",
  invalid: true,
});

// 等待示例任务执行完毕
const deadline = Date.now() + 2_000;
while ((completed.length < 1 || deadLettered.length < 1) && Date.now() < deadline) {
  await Bun.sleep(10);
}

const stats = await emails.getStats();
const dlq = await emails.listDeadLetters();

console.log("Enqueued:", { okJob: okJob.id, badJob: badJob.id });
console.log("Queue stats:", stats);
console.log(
  "Dead letters:",
  dlq.map((item) => ({ id: item.id, reason: item.reason })),
);

await app.close();
