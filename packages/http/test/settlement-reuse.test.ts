import { expect, test } from "bun:test";
import { Injectable } from "@sunxjs/core";
import {
  ErrorFilter,
  defineController,
  HttpFactory,
  HttpModule,
  type HttpMiddleware,
} from "../index.ts";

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
    r.get("/ok", { timeoutMs: 4000 }, async () => {
      await Promise.resolve();
      return "ok";
    });
    r.get("/fail", { timeoutMs: 4000 }, async () => {
      await Promise.resolve();
      throw new Error("intentional");
    });
    r.get("/chain", { timeoutMs: 500, middleware: [mw] }, async () => {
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
