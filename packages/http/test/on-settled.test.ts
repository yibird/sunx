import { expect, test } from "bun:test";
import {
  defineController,
  ErrorFilter,
  HttpError,
  HttpFactory,
  HttpModule,
  SseStream,
  type HttpContext,
  type HttpSettledEvent,
} from "../index.ts";

const server = { hostname: "127.0.0.1", port: 0 };

for (const live of [false, true]) {
  test(`onSettled: final HTTP outcomes once via ${live ? "TCP" : "inject"}`, async () => {
    const events: HttpSettledEvent[] = [];
    const release = Promise.withResolvers<void>();
    const Routes = defineController("/events", (r) => {
      r.get("/ok", () => "ok");
      r.get("/items/:id", async (ctx) =>
        ctx.json({ id: ctx.params.id }, { headers: { "x-request-id": "test" } }),
      );
      r.get(
        "/early",
        { middleware: [(ctx) => ctx.text("early", { status: 202 })] },
        () => "missed",
      );
      r.get(
        "/fail",
        {
          middleware: [
            async () => {
              throw new HttpError(418);
            },
          ],
        },
        () => "missed",
      );
      r.get("/timeout", { timeout: 35 }, async () => {
        await release.promise;
        return "late";
      });
    });
    class Filter extends ErrorFilter {
      static readonly inject = [];
      override async handleError(err: unknown, ctx: HttpContext) {
        if (err instanceof HttpError && err.status === 418)
          return ctx.text("mapped", { status: 422 });
        return super.handleError(err, ctx);
      }
    }
    await using app = await HttpFactory.create(
      {
        providers: [Routes, Filter],
        imports: [
          HttpModule.forRoot({
            server,
            onError: Filter,
            onSettled(event) {
              events.push(event);
              if (event.path === "/events/ok") throw new Error("observer threw");
              if (event.status === 202) return Promise.reject(new Error("observer rejected"));
            },
          }),
        ],
      },
      { logger: false },
    );
    const base = live ? (await app.listen()).url! : "http://localhost";
    try {
      for (const [path, status] of [
        ["/events/ok", 200],
        ["/events/items/42?q=foo", 200],
        ["/events/early", 202],
        ["/events/fail", 422],
        ["/missing", 404],
        ["/events/timeout", 504],
      ] as const) {
        const count = events.length;
        const res = live ? await fetch(new URL(path, base)) : await app.inject(path);
        expect(res.status).toBe(status);
        await res.text();
        expect(events.length).toBe(count + 1);
        const event = events[count]!;
        expect(Object.isFrozen(event)).toBe(true);
        expect(event.durationMs).toBeGreaterThanOrEqual(0);
        expect(event.method).toBe("GET");
        expect(event.path).toBe(new URL(path, base).pathname);
        expect(event.status).toBe(status);
        expect(event.aborted).toBe(false);
      }
      expect(events[1]?.route).toBe("/events/items/:id");
      expect(events[1]?.requestId).toBe("test");
      expect(events[4]?.route).toBeUndefined();
    } finally {
      release.resolve();
    }
    await app.close();
    expect(events.map((e) => e.status)).toEqual([200, 200, 202, 422, 404, 504]);
  });
}

test("settlement observes the Request URL after routing selected the handler", async () => {
  const events: HttpSettledEvent[] = [];
  const Routes = defineController((routes) => routes.get("/selected", () => "selected"));
  class ChangingUrlRequest extends Request {
    #reads = 0;
    override get url() {
      return ++this.#reads === 1
        ? "http://localhost/selected?first=yes"
        : "http://localhost/observed?second=yes";
    }
  }
  await using app = await HttpFactory.create(
    {
      providers: [Routes],
      imports: [HttpModule.forRoot({ onSettled: (event) => events.push(event) })],
    },
    { autoBootstrap: true, logger: false },
  );
  const response = await app.inject(new ChangingUrlRequest("http://localhost/selected"));
  expect(await response.text()).toBe("selected");
  expect(events).toHaveLength(1);
  expect(events[0]).toMatchObject({ route: "/selected", path: "/observed", status: 200 });
});

test("client abort wins once, even if the handler finishes later", async () => {
  const events: HttpSettledEvent[] = [];
  const entered = Promise.withResolvers<void>();
  const release = Promise.withResolvers<void>();
  const Routes = defineController("/cancel", (r) => {
    r.get("/", async () => {
      entered.resolve();
      await release.promise;
      return "late";
    });
  });
  await using app = await HttpFactory.create(
    {
      providers: [Routes],
      imports: [HttpModule.forRoot({ server, onSettled: (e) => events.push(e) })],
    },
    { logger: false },
  );
  const controller = new AbortController();
  const done = app.inject(new Request("http://localhost/cancel", { signal: controller.signal }));
  try {
    await entered.promise;
    controller.abort();
    expect(events).toHaveLength(1);
    expect(events[0]).toMatchObject({ aborted: true, status: null, route: "/cancel" });
  } finally {
    release.resolve();
  }
  await done;
  expect(events).toHaveLength(1);
  expect((await app.inject("/absent")).status).toBe(404);
  expect(events.map((e) => e.status)).toEqual([null, 404]);
});

test("real disconnect reports cancellation before a late handler completes", async () => {
  const entered = Promise.withResolvers<void>();
  const release = Promise.withResolvers<void>();
  const cancelled = Promise.withResolvers<void>();
  const events: HttpSettledEvent[] = [];
  const Routes = defineController("/work", (r) => {
    r.get("/", async () => {
      entered.resolve();
      await release.promise;
      return "late";
    });
  });
  await using app = await HttpFactory.create(
    {
      providers: [Routes],
      imports: [
        HttpModule.forRoot({
          server,
          onSettled(event) {
            events.push(event);
            cancelled.resolve();
          },
        }),
      ],
    },
    { logger: false },
  );
  const controller = new AbortController();
  const result = fetch(new URL("/work", (await app.listen()).url!), { signal: controller.signal });
  try {
    await entered.promise;
    controller.abort();
    await expect(result).rejects.toThrow();
    await Promise.race([cancelled.promise, Bun.sleep(1500)]);
    expect(events[0]).toMatchObject({ aborted: true, status: null, route: "/work" });
  } finally {
    release.resolve();
  }
  await app.close();
  expect(events).toHaveLength(1);
});

test("SSE settles when the response is created, not when the stream closes", async () => {
  const events: HttpSettledEvent[] = [];
  const stream = new SseStream({ heartbeat: 0 });
  const Routes = defineController("/stream", (r) => {
    r.sse("/", () => stream);
  });
  await using app = await HttpFactory.create(
    {
      providers: [Routes],
      imports: [HttpModule.forRoot({ server, onSettled: (e) => events.push(e) })],
    },
    { logger: false },
  );
  const res = await app.inject("/stream");
  expect(res.status).toBe(200);
  expect(stream.closed).toBe(false);
  expect(events.map((e) => e.status)).toEqual([200]);
  stream.close();
  await res.text();
  await app.close();
  expect(events).toHaveLength(1);
});

test("onSettled must be callable", async () => {
  // @ts-expect-error Invalid runtime configuration.
  const mod = HttpModule.forRoot({ onSettled: true });
  await expect(HttpFactory.create({ imports: [mod] }, { logger: false })).rejects.toThrow(
    /onSettled/,
  );
});
