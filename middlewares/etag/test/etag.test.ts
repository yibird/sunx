import { afterEach, expect, test } from "bun:test";
import { defineModule } from "@sunxjs/core";
import {
  Controller,
  Get,
  HttpDefinitionError,
  HttpFactory,
  HttpModule,
  Post,
  Sse,
  type HttpApp,
  type MiddlewareInput,
} from "@sunxjs/http";
import { etag } from "../index.ts";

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

  @Post("/items")
  create() {
    return { created: true };
  }

  @Get("/no-store")
  noStore() {
    return new Response(JSON.stringify({ secret: 1 }), {
      headers: { "content-type": "application/json", "cache-control": "no-store" },
    });
  }

  @Get("/preset-etag")
  presetEtag() {
    return new Response("fixed", {
      headers: { etag: '"preset-v1"', "cache-control": "public, max-age=60" },
    });
  }

  @Get("/empty-204")
  empty204() {
    return null;
  }

  @Get("/large")
  large() {
    return "x".repeat(256);
  }

  @Get("/large-stream")
  largeStream() {
    const enc = new TextEncoder();
    return new Response(
      new ReadableStream<Uint8Array>({
        start(c) {
          for (let i = 0; i < 6; i++) c.enqueue(enc.encode("abcdefgh"));
          c.close();
        },
      }),
      { headers: { "content-type": "text/plain" } },
    );
  }

  @Sse("/stream")
  async *stream() {
    yield { data: "ping" };
  }
}

async function makeApp(middleware: readonly MiddlewareInput[]) {
  const feature = defineModule({ name: "EtagTest", providers: [SampleController] });
  const app = await HttpFactory.create(
    defineModule({
      name: "Root",
      imports: [feature, HttpModule.forRoot({ middleware })],
    }),
  );
  apps.push(app);
  return app;
}

test("etag rejects invalid options at configuration time", () => {
  expect(() => etag(null as never)).toThrow(HttpDefinitionError);
  expect(() => etag({ typo: true } as never)).toThrow(/unknown option "typo"/i);
  expect(() => etag({ maxBytes: 0 })).toThrow(HttpDefinitionError);
});

test("etag generates weak/strong ETags, handles If-None-Match 304, and skips no-store, 204, SSE, and oversized bodies", async () => {
  const app = await makeApp([etag({ maxBytes: 32 })]);

  const r1 = await app.inject("/api/hello");
  expect(r1.status).toBe(200);
  const tag = r1.headers.get("etag");
  expect(tag).toMatch(/^W\/"[0-9a-f]+-[A-Za-z0-9_-]+"$/);

  const r304 = await app.inject({ path: "/api/hello", headers: { "if-none-match": tag! } });
  expect(r304.status).toBe(304);
  expect(r304.headers.get("etag")).toBe(tag);
  expect(await r304.text()).toBe("");

  const strongTag = tag!.slice(2);
  const r304List = await app.inject({
    path: "/api/hello",
    headers: { "if-none-match": `"other", ${strongTag}` },
  });
  expect(r304List.status).toBe(304);

  const r304Wild = await app.inject({ path: "/api/hello", headers: { "if-none-match": "*" } });
  expect(r304Wild.status).toBe(304);

  const preset = await app.inject({
    path: "/api/preset-etag",
    headers: { "if-none-match": '"preset-v1"' },
  });
  expect(preset.status).toBe(304);
  expect(preset.headers.get("cache-control")).toBe("public, max-age=60");
  expect((await app.inject("/api/preset-etag")).headers.get("etag")).toBe('"preset-v1"');

  expect(
    (await app.inject({ method: "POST", path: "/api/items", body: "a" })).headers.get("etag"),
  ).toBeNull();
  expect((await app.inject("/api/no-store")).headers.get("etag")).toBeNull();
  expect((await app.inject("/api/empty-204")).headers.get("etag")).toBeNull();
  expect((await app.inject("/api/large")).headers.get("etag")).toBeNull();

  // Oversized streaming response bypasses ETag without deadlocking on Response.clone() tee cancel
  const bigStream = await app.inject("/api/large-stream");
  expect(bigStream.status).toBe(200);
  expect(bigStream.headers.get("etag")).toBeNull();
  expect((await bigStream.text()).length).toBe(48);

  const sseRes = await app.inject("/api/stream");
  expect(sseRes.headers.get("etag")).toBeNull();
  await sseRes.body?.cancel();

  const appStrong = await makeApp([etag({ weak: false })]);
  const strongRes = await appStrong.inject("/api/hello");
  expect(strongRes.headers.get("etag")).toMatch(/^"[0-9a-f]+-[A-Za-z0-9_-]+"$/);
});
