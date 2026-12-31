import { createApp, defineModule, Injectable } from "@sunxjs/core";
import {
  MemoryQueueDriver,
  Process,
  Processor,
  QueueManager,
  QueueModule,
  type JobContext,
} from "@sunxjs/queue";

export function createQueueApp() {
  const handled: string[] = [];

  @Processor("emails")
  @Injectable()
  class EmailProcessor {
    @Process()
    async send(ctx: JobContext<{ to: string }>) {
      handled.push(ctx.data.to);
    }
  }

  return {
    handled,
    app: createApp(
      defineModule({
        name: "QueueDemo",
        imports: [
          QueueModule.forRoot({
            driver: new MemoryQueueDriver(),
            autoStart: true,
          }),
        ],
        providers: [EmailProcessor],
      }),
    ),
  };
}

if (import.meta.main) {
  const { app, handled } = createQueueApp();
  await app.init();
  await app.start();
  await app.get(QueueManager).queue("emails").enqueue("send", { to: "ada@example.com" });
  await Bun.sleep(50);
  console.log("Handled:", handled);
  await app.close();
}
