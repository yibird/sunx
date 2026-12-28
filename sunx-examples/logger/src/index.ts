import { defineModule } from "@sunxjs/core";
import { defineController, HttpFactory, HttpModule } from "@sunxjs/http";
import { createStructuredLogger, LoggerModule, MemoryTransport } from "@sunxjs/logger";
import { getRequestLogger, getRequestTrace, httpLogging } from "@sunxjs/logger/http";

export function createLoggerApp() {
  const memory = new MemoryTransport();
  const logger = createStructuredLogger({
    level: "info",
    transports: [memory],
    mask: { fields: ["password", "token"] },
  });

  const PingCtrl = defineController({ name: "PingCtrl", path: "/api" }, (r) => {
    r.get("/ping", (ctx) => {
      const reqLog = getRequestLogger(ctx);
      reqLog?.info("handling ping", { password: "secret-value" });
      return { traceId: getRequestTrace(ctx)?.traceId ?? null };
    });
  });

  return {
    memory,
    app: HttpFactory.create(
      defineModule({
        name: "LoggerDemo",
        imports: [
          LoggerModule.forRoot(logger, { global: true }),
          HttpModule.forRoot({
            logRoutes: false,
            banner: false,
            session: false,
            middleware: [httpLogging(logger)],
          }),
        ],
        providers: [PingCtrl],
      }),
      { logger },
    ),
  };
}

if (import.meta.main) {
  const { app: appP, memory } = createLoggerApp();
  await using app = await appP;
  await app.inject("/api/ping");
  console.log("Captured logs:", memory.records.length);
}
