import { afterEach, expect, test } from "bun:test";
import { defineModule } from "@sunxjs/core";
import * as fc from "fast-check";
import {
  Controller,
  HttpDefinitionError,
  HttpFactory,
  HttpModule,
  Post,
  type HttpApp,
  type HttpContext,
} from "@sunxjs/http";
import { bodyLimit } from "../index.ts";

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
  @Post("/items")
  async create(ctx: HttpContext) {
    const text = await ctx.req.text();
    return { created: true, size: text.length, text };
  }
}

test("bodyLimit rejects invalid options at configuration time", () => {
  expect(() => bodyLimit(null as never)).toThrow(HttpDefinitionError);
  expect(() => bodyLimit({ maxBytes: 16, typo: true } as never)).toThrow(/unknown option "typo"/i);
  expect(() => bodyLimit({ maxBytes: 0 })).toThrow(HttpDefinitionError);
});

test("bodyLimit rejects oversized Content-Length and chunked streams with 413 while leaving valid bodies unconsumed", async () => {
  const feature = defineModule({ name: "BodyLimitTest", providers: [SampleController] });
  const app = await HttpFactory.create(
    defineModule({
      name: "Root",
      imports: [
        feature,
        HttpModule.forRoot({
          middleware: [bodyLimit({ maxBytes: 16, message: "Payload too big" })],
          server: { hostname: "127.0.0.1", port: 0 },
        }),
      ],
    }),
  );
  apps.push(app);

  const okRes = await app.inject({
    method: "POST",
    path: "/api/items",
    body: "1234567890",
  });
  expect(okRes.status).toBe(201);
  expect(await okRes.json()).toEqual({ created: true, size: 10, text: "1234567890" });

  const headerTooBig = await app.inject({
    method: "POST",
    path: "/api/items",
    headers: { "content-length": "64" },
    body: "x".repeat(64),
  });
  expect(headerTooBig.status).toBe(413);
  expect(await headerTooBig.json()).toEqual({ statusCode: 413, message: "Payload too big" });

  const stream = new ReadableStream<Uint8Array>({
    start(controller) {
      controller.enqueue(new TextEncoder().encode("1234567890"));
      controller.enqueue(new TextEncoder().encode("1234567890"));
      controller.close();
    },
  });
  const streamTooBig = await app.server.fetch(
    new Request("http://localhost/api/items", { method: "POST", body: stream }),
  );
  expect(streamTooBig.status).toBe(413);

  const server = await app.listen(0);
  const base = server.url!.replace(/\/$/, "");

  await fc.assert(
    fc.asyncProperty(fc.integer({ min: 0, max: 36 }), async (length) => {
      const body = "a".repeat(length);
      const headers = { "content-type": "text/plain" };
      const injected = await app.server.fetch({
        method: "POST",
        url: "/api/items",
        headers,
        body,
      });
      const live = await fetch(`${base}/api/items`, { method: "POST", headers, body });
      const [injectBody, liveBody] = await Promise.all([injected.text(), live.text()]);
      expect({ status: live.status, body: liveBody }).toEqual({
        status: injected.status,
        body: injectBody,
      });
      expect(injected.status).toBe(length > 16 ? 413 : 201);
    }),
    { numRuns: 20 },
  );
});

test("bodyLimit enforces maxBytes over chunked streams without Content-Length across arbitrary chunk splits", async () => {
  const MAX = 32;
  const feature = defineModule({ name: "ChunkProp", providers: [SampleController] });
  const app = await HttpFactory.create(
    defineModule({
      name: "Root",
      imports: [
        feature,
        HttpModule.forRoot({
          middleware: [bodyLimit({ maxBytes: MAX })],
        }),
      ],
    }),
  );
  apps.push(app);

  await fc.assert(
    fc.asyncProperty(
      fc.array(fc.stringMatching(/^[a-z]{1,12}$/), { minLength: 1, maxLength: 8 }),
      async (chunks) => {
        const expected = chunks.join("");
        const encoder = new TextEncoder();
        const stream = new ReadableStream<Uint8Array>({
          start(controller) {
            for (const c of chunks) controller.enqueue(encoder.encode(c));
            controller.close();
          },
        });
        const req = new Request("http://localhost/api/items", {
          method: "POST",
          headers: { "content-type": "text/plain" },
          body: stream,
        });
        const res = await app.server.fetch(req);
        if (expected.length > MAX) {
          expect(res.status).toBe(413);
        } else {
          expect(res.status).toBe(201);
          expect(await res.json()).toEqual({
            created: true,
            size: expected.length,
            text: expected,
          });
        }
      },
    ),
    { numRuns: 30 },
  );
});
