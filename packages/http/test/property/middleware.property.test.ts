import { expect, test } from "bun:test";
import type { BunRequest } from "bun";
import * as fc from "fast-check";
import { RequestContext } from "../../src/context/index.ts";
import { composeMiddleware } from "../../src/middleware/index.ts";
import { RequestTracker } from "../../src/server/tracker.ts";
import type { HttpMiddleware, HttpNext, HttpSyncNext } from "../../src/types.ts";

const NUM_RUNS = 30;

function context(): RequestContext {
  return new RequestContext(
    new Request("http://localhost/test") as unknown as BunRequest,
    { path: "/test", method: "GET" } as never,
    undefined,
  );
}

test("middleware executes outside-in and unwinds inside-out for any chain length", async () => {
  await fc.assert(
    fc.asyncProperty(fc.integer({ min: 0, max: 8 }), async (count) => {
      const trace: string[] = [];
      const middleware: HttpMiddleware[] = [];
      for (let index = 0; index < count; index++) {
        middleware.push({
          async handle(_ctx, next) {
            trace.push(`enter:${index}`);
            const response = await next();
            trace.push(`exit:${index}`);
            return response;
          },
        });
      }
      const response = await composeMiddleware(middleware, async () => {
        trace.push("handler");
        return new Response("ok");
      })(context());
      expect(await response.text()).toBe("ok");
      const expected = [
        ...Array.from({ length: count }, (_, index) => `enter:${index}`),
        "handler",
        ...Array.from({ length: count }, (_, index) => `exit:${count - 1 - index}`),
      ];
      expect(trace).toEqual(expected);
    }),
    { numRuns: NUM_RUNS },
  );
});

test("a middleware may short-circuit any prefix and skip all downstream work", async () => {
  await fc.assert(
    fc.asyncProperty(fc.integer({ min: 0, max: 6 }), async (shortCircuitAt) => {
      const trace: string[] = [];
      const middleware: HttpMiddleware[] = [];
      for (let index = 0; index < 8; index++) {
        middleware.push({
          async handle(_ctx, next) {
            trace.push(String(index));
            if (index === shortCircuitAt) return new Response(`stop:${index}`);
            return next();
          },
        });
      }
      const response = await composeMiddleware(middleware, async () => {
        trace.push("handler");
        return new Response("handler");
      })(context());
      expect(await response.text()).toBe(shortCircuitAt < 8 ? `stop:${shortCircuitAt}` : "handler");
      expect(trace).toEqual([
        ...Array.from({ length: shortCircuitAt + 1 }, (_, index) => String(index)),
      ]);
    }),
    { numRuns: NUM_RUNS },
  );
});

test("calling next() twice always rejects and synchronous throws become rejections", async () => {
  const doubleNext: HttpMiddleware = {
    async handle(_ctx, next) {
      await next();
      return next();
    },
  };
  await expect(
    composeMiddleware([doubleNext], async () => new Response("ok"))(context()),
  ).rejects.toThrow(/next\(\) called multiple times/);
  const throwing: HttpMiddleware = {
    handle() {
      throw new Error("sync boom");
    },
  };
  await expect(
    composeMiddleware([throwing], async () => new Response("ok"))(context()),
  ).rejects.toThrow("sync boom");
});

test("pooled mixed stacks isolate concurrent requests, short circuits and duplicate next calls", async () => {
  await fc.assert(
    fc.asyncProperty(fc.array(fc.boolean(), { minLength: 1, maxLength: 8 }), async (flags) => {
      const tracker = new RequestTracker<RequestContext>();
      let stale: HttpNext | undefined;
      const stop = context();
      const stack: HttpMiddleware[] = flags.map((sync, i) => ({
        sync,
        async handle(ctx, next) {
          if (ctx === stop && i === flags.length - 1) {
            stale = next;
            return new Response("stop");
          }
          await Promise.resolve();
          const result = (next as HttpSyncNext)();
          expect(result instanceof Response).toBe(sync && i === flags.length - 1);
          const response = await result;
          await expect(next()).rejects.toThrow("next() called multiple times.");
          return response;
        },
      }));
      const chain = composeMiddleware(stack, (ctx) => new Response(ctx.request.headers.get("id")));
      const run = async (ctx: RequestContext, id: string) => {
        tracker.beginFast(ctx);
        ctx.request.headers.set("id", id);
        try {
          expect(await (await chain(ctx)).text()).toBe(id);
        } finally {
          tracker.finish(ctx);
        }
      };
      await run(stop, "stop");
      for (let i = 0; i < 2; i++) {
        const running = [run(context(), "a"), run(context(), "b")];
        await expect(stale!()).rejects.toThrow("next() called multiple times.");
        await Promise.all(running);
        expect(tracker.size).toBe(0);
      }
    }),
    { numRuns: 30 },
  );
});
