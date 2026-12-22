import { afterEach, expect, test } from "bun:test";
import { defineModule } from "@sunxjs/core";
import {
  Controller,
  Get,
  HttpDefinitionError,
  HttpFactory,
  HttpModule,
  type HttpApp,
  type MiddlewareInput,
} from "@sunxjs/http";
import { health } from "../index.ts";

const apps: HttpApp[] = [];

afterEach(async () => {
  for (const app of apps.splice(0)) {
    try {
      await app.close();
    } catch {
      /* already closed */
    }
  }
});

@Controller("/api")
class SampleController {
  @Get("/hello")
  hello() {
    return { message: "hello" };
  }
}

async function makeApp(middleware: readonly MiddlewareInput[]) {
  const feature = defineModule({ name: "HealthTest", providers: [SampleController] });
  const app = await HttpFactory.create(
    defineModule({
      name: "Root",
      imports: [feature, HttpModule.forRoot({ middleware })],
    }),
  );
  apps.push(app);
  return app;
}

test("health rejects invalid options", () => {
  expect(() => health(null as never)).toThrow(HttpDefinitionError);
  expect(() => health({ timeoutMs: 0 })).toThrow(HttpDefinitionError);
  expect(() => health({ path: "/health" } as never)).toThrow(/unknown option "path"/i);
});

test("health serves liveness/readiness probes with async checks, timeouts, HEAD, and custom paths", async () => {
  let dbHealthy = true;
  let cacheShouldThrow = false;
  let slowHang = false;

  const app = await makeApp([
    health({
      livenessPath: "/health/live",
      readinessPath: "/health/ready",
      timeoutMs: 30,
      checks: {
        db: async () => dbHealthy,
        cache: () => {
          if (cacheShouldThrow) throw new Error("redis down");
        },
        slow: async () => {
          if (slowHang) await new Promise<void>(() => {});
        },
      },
    }),
  ]);

  const live = await app.inject("/health/live");
  expect(live.status).toBe(200);
  expect(live.headers.get("cache-control")).toBe("no-store");
  expect(await live.json()).toEqual({ status: "ok" });

  const liveHead = await app.inject({ method: "HEAD", path: "/health/live" });
  expect(liveHead.status).toBe(200);
  expect(await liveHead.text()).toBe("");

  const readyOk = await app.inject("/health/ready");
  expect(readyOk.status).toBe(200);
  expect(await readyOk.json()).toEqual({
    status: "ok",
    checks: { db: { status: "ok" }, cache: { status: "ok" }, slow: { status: "ok" } },
  });

  dbHealthy = false;
  cacheShouldThrow = true;
  const readyFail = await app.inject("/health/ready");
  expect(readyFail.status).toBe(503);
  expect(await readyFail.json()).toEqual({
    status: "error",
    checks: {
      db: { status: "error", message: "Health check returned false" },
      cache: { status: "error", message: "redis down" },
      slow: { status: "ok" },
    },
  });

  dbHealthy = true;
  cacheShouldThrow = false;
  slowHang = true;
  const readyTimeout = await app.inject("/health/ready");
  expect(readyTimeout.status).toBe(503);
  const timeoutBody = (await readyTimeout.json()) as {
    status: string;
    checks: { slow: { status: string; message: string } };
  };
  expect(timeoutBody.status).toBe("error");
  expect(timeoutBody.checks.slow.message).toContain("timed out");

  expect((await app.inject({ method: "POST", path: "/health/live" })).status).toBe(404);
  const appDisabled = await makeApp([health({ livenessPath: false, readinessPath: false })]);
  expect((await appDisabled.inject("/livez")).status).toBe(404);
  expect((await appDisabled.inject("/readyz")).status).toBe(404);

  const overlap = await makeApp([health({ livenessPath: "/api/hello" })]);
  expect(await (await overlap.inject("/api/hello")).json()).toEqual({ status: "ok" });
});

test("live draining exempts health liveness probe while returning 503 for readiness and traffic", async () => {
  const feature = defineModule({ name: "HealthDrain", providers: [SampleController] });
  const app = await HttpFactory.create(
    defineModule({
      name: "Root",
      imports: [
        feature,
        HttpModule.forRoot({
          middleware: [health()],
          server: { port: 0, hostname: "127.0.0.1" },
          shutdown: { drainDelay: 150, timeout: 2_000 },
        }),
      ],
    }),
  );
  apps.push(app);
  const server = await app.listen();
  const base = server.url!.replace(/\/$/, "");

  const stopping = app.stop();
  while (!server.draining) await Bun.sleep(1);

  expect((await fetch(`${base}/api/hello`)).status).toBe(503);
  expect((await fetch(`${base}/readyz`)).status).toBe(503);

  const livez = await fetch(`${base}/livez`);
  expect(livez.status).toBe(200);
  expect(await livez.json()).toEqual({ status: "ok" });

  await stopping;
  expect(server.state).toBe("stopped");
});
