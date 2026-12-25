// Run after build: NODE_ENV=production bun packages/http/qa/linux-production.ts
import { strict as assert } from "node:assert";

const ids = ["alpha", "bravo", "charlie", "delta"];

async function serve() {
  assert.equal(process.env.NODE_ENV, "production");
  assert(process.send, "The QA server requires its parent IPC channel");
  // Typecheck against the public source API even when dist hasn't been built yet.
  const entry = new URL("../dist/index.js", import.meta.url);
  const {
    HttpFactory,
    HttpModule,
    HttpError,
    defineController,
    createSchemaAdapter,
  }: typeof import("../index.ts") = await import(entry.href);

  const positive = (field: string) =>
    createSchemaAdapter<number>((raw) => {
      const value = Number((raw as Record<string, unknown> | null)?.[field]);
      return Number.isSafeInteger(value) && value > 0
        ? { value }
        : { issues: [{ path: [field], message: "Expected a positive integer" }] };
    });
  const order = {
    params: positive("id"),
    query: positive("page"),
    headers: positive("x-shop"),
    body: positive("quantity"),
  };

  const disposed: string[] = [];
  const concurrent = Promise.withResolvers<void>();
  let arrived = 0;
  let cancelled = false;
  class Resource {
    id = "";
    dispose() {
      disposed.push(this.id);
    }
  }

  const Routes = defineController("/", (r) => {
    r.get("/status/:id", (ctx) => ({
      id: ctx.params.id,
      disposed: disposed.toSorted(),
      cancelled,
    }));
    r.post("/orders/:id", order, (ctx) => ctx.valid);
    r.get("/scope/:id", async (ctx) => {
      const resource = await ctx.scope.resolve(Resource);
      resource.id = ctx.params.id;
      if (++arrived === ids.length) concurrent.resolve();
      await concurrent.promise;
      const again = await ctx.scope.resolve(Resource);
      return { id: resource.id, same: resource === again };
    });
    r.get("/timeout", { timeout: 50 }, async ({ signal }) => {
      await new Promise<void>((resolve) => {
        signal.addEventListener("abort", () => resolve(), { once: true });
      });
      cancelled =
        signal.aborted && signal.reason instanceof HttpError && signal.reason.status === 504;
      return "late";
    });
    r.get("/hold", async () => {
      const release = Promise.withResolvers<void>();
      process.once("message", (message) => {
        assert.equal(message, "release");
        process.disconnect!();
        release.resolve();
      });
      process.send!("entered");
      await release.promise;
      return "completed";
    });
  });

  const http = HttpModule.forRoot({
    server: { hostname: "127.0.0.1", port: 0, development: false },
    shutdown: { drainDelay: 1500, timeout: 10_000 },
  });
  const app = await HttpFactory.create(
    {
      imports: [http],
      providers: [Routes, { provide: Resource, useClass: Resource, scope: "scoped", inject: [] }],
    },
    { logger: false },
  );
  app.enableShutdownHooks({
    signals: ["SIGTERM"],
    onAfterClose() {
      console.log(`closed ${app.state} ${app.server.state} ${app.server.activeRequests}`);
    },
  });
  const server = await app.listen();
  process.send(server.port!);
}

async function verify() {
  const ready = Promise.withResolvers<number>();
  const entered = Promise.withResolvers<void>();
  const child = Bun.spawn([process.execPath, import.meta.path, "--serve"], {
    env: { ...process.env, NODE_ENV: "production" },
    stdout: "pipe",
    stderr: "inherit",
    timeout: 15_000,
    killSignal: "SIGKILL",
    ipc(message) {
      if (typeof message === "number") ready.resolve(message);
      if (message === "entered") entered.resolve();
    },
  });
  try {
    const prematureExit = child.exited.then((code) => {
      throw new Error(`HTTP child exited before handshake: ${child.signalCode ?? code}`);
    });
    const port = await Promise.race([ready.promise, prematureExit]);
    assert(Number.isInteger(port) && port > 0 && port <= 65535);
    const request = (path: string, init?: RequestInit) =>
      fetch(`http://127.0.0.1:${port}${path}`, {
        ...init,
        proxy: false,
        redirect: "error",
        keepalive: false,
        signal: AbortSignal.timeout(5000),
      });
    async function json(path: string, status: number, init?: RequestInit) {
      const response = await request(path, init);
      assert.equal(response.status, status, path);
      return response.json();
    }

    const post = (shop: string, quantity: number) => ({
      method: "POST",
      headers: { "content-type": "application/json", "x-shop": shop },
      body: JSON.stringify({ quantity }),
    });
    assert.deepEqual(await json("/orders/42?page=2", 201, post("7", 3)), {
      params: 42,
      query: 2,
      headers: 7,
      body: 3,
    });
    assert.deepEqual(await json("/orders/no?page=0", 400, post("bad", -1)), {
      statusCode: 400,
      message: "Request validation failed",
      details: {
        issues: [
          ["params", "id"],
          ["query", "page"],
          ["headers", "x-shop"],
          ["body", "quantity"],
        ].map(([source, field]) => ({
          source,
          path: [field],
          message: "Expected a positive integer",
        })),
      },
    });
    await Promise.all(
      ids.map(async (id) => {
        assert.deepEqual(await json(`/scope/${id}`, 200), { id, same: true });
      }),
    );
    assert.deepEqual(await json("/timeout", 504), {
      statusCode: 504,
      message: "Request timed out",
    });
    assert.deepEqual(await json("/status/live", 200), {
      id: "live",
      disposed: ids,
      cancelled: true,
    });

    async function drain() {
      await Promise.race([entered.promise, prematureExit]);
      child.kill("SIGTERM");
      // A probe can race signal delivery. Release only after a fresh connection sees drain mode.
      for (let i = 0; i < 64; i++) {
        const response = await request("/status/live");
        const body = await response.text();
        if (response.status === 503) {
          assert.equal(body, "Service Unavailable");
          child.send("release");
          return;
        }
        assert.equal(response.status, 200);
      }
      assert.fail("No 503 during drain");
    }
    const [held] = await Promise.all([request("/hold"), drain()]);
    assert.equal(held.status, 200);
    assert.equal(await held.text(), "completed");
    assert.equal(await child.exited, 0, "HTTP child failed to exit cleanly within 15s");
    assert.equal(child.signalCode, null);
    // Read through EOF so duplicate hooks and a hook followed by a hung process cannot pass.
    assert.equal((await child.stdout.text()).trim(), "closed stopped stopped 0");
    console.log(
      "Linux HTTP production QA passed: routing, validation, scopes, 504, SIGTERM drain and exit",
    );
  } finally {
    if (child.exitCode === null && child.signalCode === null) child.kill("SIGKILL");
    await child.exited;
  }
}

if (process.platform !== "linux") {
  console.log("Skipping Linux HTTP production QA on", process.platform);
} else if (Bun.argv[2] === "--serve") {
  await serve();
} else {
  await verify();
}
