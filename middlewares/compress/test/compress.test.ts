import { brotliDecompressSync } from "node:zlib";
import { describe, expect, test } from "bun:test";
import { Module } from "@sunxjs/core";
import {
  Controller,
  Get,
  HttpDefinitionError,
  HttpFactory,
  HttpModule,
  type HttpContext,
} from "@sunxjs/http";
import { compress, negotiateEncoding } from "../index.ts";

describe("@sunxjs/http-compress", () => {
  test("preserves zero-Promise synchronous return when Accept-Encoding is absent or Content-Length < threshold", () => {
    const mw = compress({ threshold: 1024 });
    expect(mw.sync).toBe(true);

    const noEncCtx = {
      method: "GET",
      headers: new Headers(),
    } as unknown as HttpContext;
    const syncRes = mw.handle(
      noEncCtx,
      (() =>
        new Response('{"ok":true}', {
          headers: { "content-type": "application/json", "content-length": "11" },
        })) as never,
    );
    expect(syncRes instanceof Response).toBe(true);
    expect(syncRes instanceof Promise).toBe(false);
    expect((syncRes as Response).headers.get("vary")).toBe("Accept-Encoding");

    const belowThresholdCtx = {
      method: "GET",
      headers: new Headers({ "accept-encoding": "zstd, gzip" }),
    } as unknown as HttpContext;
    const syncSmall = mw.handle(
      belowThresholdCtx,
      (() =>
        new Response('{"ok":true}', {
          headers: { "content-type": "application/json", "content-length": "11" },
        })) as never,
    );
    expect(syncSmall instanceof Response).toBe(true);
    expect(syncSmall instanceof Promise).toBe(false);
    expect((syncSmall as Response).headers.get("content-encoding")).toBeNull();
  });

  test("negotiates zstd, br, gzip, deflate with RFC 9110 q-values and decompresses both buffered and streaming responses", async () => {
    expect(negotiateEncoding("gzip;q=0.8, zstd;q=0.9, br;q=1.0", ["zstd", "br", "gzip"])).toBe(
      "br",
    );
    expect(negotiateEncoding("zstd;q=0, *;q=0.5", ["zstd", "gzip"])).toBe("gzip");
    expect(negotiateEncoding("zstd;q=0, gzip;q=0", ["zstd", "gzip"])).toBeUndefined();

    const largePayload = { items: Array.from({ length: 120 }, (_, i) => ({ id: i, tag: "sunx" })) };

    @Controller("/data")
    class DataController {
      @Get("/json")
      json() {
        return new Response(JSON.stringify(largePayload), {
          headers: {
            "content-type": "application/json; charset=utf-8",
            etag: '"strong-v1"',
          },
        });
      }

      @Get("/small")
      small() {
        return { ok: true };
      }

      @Get("/stream")
      stream() {
        const encoder = new TextEncoder();
        const stream = new ReadableStream<Uint8Array>({
          start(controller) {
            for (let i = 0; i < 10; i++) {
              controller.enqueue(encoder.encode(`chunk-${i}-${"x".repeat(200)}\n`));
            }
            controller.close();
          },
        });
        return new Response(stream, { headers: { "content-type": "text/plain; charset=utf-8" } });
      }
    }

    @Module({
      imports: [
        HttpModule.forRoot({
          controllers: [DataController],
          middleware: [compress({ threshold: 512 })],
        }),
      ],
      providers: [DataController],
    })
    class AppModule {}

    const app = await HttpFactory.create(AppModule);

    // 1. zstd compression via Bun.zstdCompressSync
    const zstdRes = await app.inject({
      method: "GET",
      path: "/data/json",
      headers: { "accept-encoding": "gzip, zstd" },
    });
    expect(zstdRes.headers.get("content-encoding")).toBe("zstd");
    expect(zstdRes.headers.get("vary")).toContain("Accept-Encoding");
    expect(zstdRes.headers.get("etag")).toBe('W/"strong-v1"');
    const zstdDecoded = Bun.zstdDecompressSync(new Uint8Array(await zstdRes.arrayBuffer()));
    expect(JSON.parse(new TextDecoder().decode(zstdDecoded))).toEqual(largePayload);

    // 2. brotli compression
    const brRes = await app.inject({
      method: "GET",
      path: "/data/json",
      headers: { "accept-encoding": "br" },
    });
    expect(brRes.headers.get("content-encoding")).toBe("br");
    const brDecoded = brotliDecompressSync(new Uint8Array(await brRes.arrayBuffer()));
    expect(JSON.parse(new TextDecoder().decode(brDecoded))).toEqual(largePayload);

    // 3. gzip & deflate compression
    const gzipRes = await app.inject({
      method: "GET",
      path: "/data/json",
      headers: { "accept-encoding": "gzip" },
    });
    expect(gzipRes.headers.get("content-encoding")).toBe("gzip");
    const gzipDecoded = Bun.gunzipSync(new Uint8Array(await gzipRes.arrayBuffer()));
    expect(JSON.parse(new TextDecoder().decode(gzipDecoded))).toEqual(largePayload);

    const deflateRes = await app.inject({
      method: "GET",
      path: "/data/json",
      headers: { "accept-encoding": "deflate" },
    });
    expect(deflateRes.headers.get("content-encoding")).toBe("deflate");
    const deflateDecoded = Bun.inflateSync(new Uint8Array(await deflateRes.arrayBuffer()));
    expect(JSON.parse(new TextDecoder().decode(deflateDecoded))).toEqual(largePayload);

    // 4. Multi-chunk ReadableStream compressed via Bun 1.5 native CompressionStream("zstd")
    const streamRes = await app.inject({
      method: "GET",
      path: "/data/stream",
      headers: { "accept-encoding": "zstd" },
    });
    expect(streamRes.headers.get("content-encoding")).toBe("zstd");
    const streamText = new TextDecoder().decode(
      Bun.zstdDecompressSync(new Uint8Array(await streamRes.arrayBuffer())),
    );
    expect(streamText).toContain("chunk-0-");
    expect(streamText).toContain("chunk-9-");

    // 5. Small payload (< 512B) stays uncompressed
    const smallRes = await app.inject({
      method: "GET",
      path: "/data/small",
      headers: { "accept-encoding": "zstd, gzip" },
    });
    expect(smallRes.headers.get("content-encoding")).toBeNull();
    expect(await smallRes.json()).toEqual({ ok: true });

    await app.close();
  });

  test("validates options eagerly", () => {
    expect(() => compress({ encodings: [] })).toThrow(HttpDefinitionError);
    expect(() => compress({ encodings: ["lz4" as never] })).toThrow(HttpDefinitionError);
    expect(() => compress({ threshold: -5 })).toThrow(HttpDefinitionError);
    expect(() => compress({ unknown: true } as never)).toThrow(HttpDefinitionError);
  });
});
