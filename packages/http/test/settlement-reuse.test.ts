import { expect, test } from "bun:test";
import { Injectable } from "@sunxjs/core";
import {
  ErrorFilter,
  defineController,
  HttpFactory,
  HttpModule,
  type HttpMiddleware,
} from "../index.ts";

test("async middleware settlement reuses slots across inject and TCP requests", async () => {
  let scopesDisposed = 0;
  class ScopedResource {
    dispose() {
      scopesDisposed++;
    }
  }
  Injectable()(ScopedResource);

  let closeApp = async () => {};
  try {
    const mw: HttpMiddleware = {
      async handle(ctx, next) {
        await Promise.resolve();
        await ctx.scope.resolve(ScopedResource);
        ctx.cookies.set("settled", "yes");
        if (ctx.path === "/invalid") return "invalid" as unknown as Response;
        return await next();
      },
    };
    const controller = defineController((r) => {
      r.get("/ok", { middleware: [mw] }, async () => "ok");
      r.get("/invalid", { middleware: [mw] }, async () => "invalid");
      r.get("/fail", { middleware: [mw] }, async () => {
        throw new Error("intentional");
      });
    });
    const app = await HttpFactory.create(
      {
        imports: [HttpModule.forRoot({ server: { port: 0, hostname: "127.0.0.1" } })],
        providers: [
          controller,
          { provide: ScopedResource, useClass: ScopedResource, scope: "scoped" },
        ],
      },
      { autoBootstrap: true, logger: false },
    );
    closeApp = () => app.close();
    const server = await app.listen();

    const cases = [
      ["ok", 200],
      ["fail", 500],
      ["invalid", 500],
      ["ok", 200],
    ] as const;
    const injected = await Promise.all(
      cases.map(([path]) => app.inject(new Request(`http://localhost/${path}`))),
    );
    for (const [index, response] of injected.entries()) {
      expect(response.status).toBe(cases[index]![1]);
      expect(response.headers.get("set-cookie")).toContain("settled=yes");
    }
    expect(scopesDisposed).toBe(4);
    const tcp = await Promise.all(cases.map(([path]) => fetch(new URL(`/${path}`, server.url))));
    for (const [index, response] of tcp.entries()) {
      expect(response.status).toBe(cases[index]![1]);
      expect(response.headers.get("set-cookie")).toContain("settled=yes");
      await response.body?.cancel();
    }
    expect(scopesDisposed).toBe(8);
    expect(server.activeRequests).toBe(0);
  } finally {
    await closeApp();
  }
});

test("reused timed slots handle ordinary, middleware and asynchronously mapped failures", async () => {
  @Injectable()
  class MappedError extends ErrorFilter {
    override async handleError(): Promise<Response> {
      await Promise.resolve();
      return new Response("mapped", { status: 500 });
    }
  }
  const mw: HttpMiddleware = {
    async handle(_ctx, next) {
      return await next();
    },
  };
  const controller = defineController((r) => {
    r.get("/ok", { timeout: 4000 }, async () => {
      await Promise.resolve();
      return "ok";
    });
    r.get("/fail", { timeout: 4000 }, async () => {
      await Promise.resolve();
      throw new Error("intentional");
    });
    r.get("/chain", { timeout: 500, middleware: [mw] }, async () => {
      await Promise.resolve();
      return "chain";
    });
  });
  const app = await HttpFactory.create(
    {
      imports: [
        HttpModule.forRoot({
          server: { port: 0, hostname: "127.0.0.1" },
          onError: MappedError,
        }),
      ],
      providers: [controller, MappedError],
    },
    { autoBootstrap: true, logger: false },
  );
  try {
    for (const path of ["ok", "fail", "chain", "fail", "ok", "chain"]) {
      const response = await app.inject(new Request("http://localhost/" + path));
      expect(response.status).toBe(path === "fail" ? 500 : 200);
      expect(await response.text()).toBe(path === "fail" ? "mapped" : path);
    }
  } finally {
    await app.close();
  }
});
