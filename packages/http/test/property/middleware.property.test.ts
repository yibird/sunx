import { expect, test } from "bun:test";
import type { BunRequest } from "bun";
import * as fc from "fast-check";
import { RequestContext } from "../../src/context/index.ts";
import { composeMiddleware } from "../../src/middleware/index.ts";
import type { HttpMiddleware } from "../../src/types.ts";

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
