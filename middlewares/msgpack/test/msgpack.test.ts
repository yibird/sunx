import { describe, expect, test } from "bun:test";
import { Module } from "@sunxjs/core";
import {
  Controller,
  createSchemaAdapter,
  defineRouteSchemas,
  Get,
  HttpDefinitionError,
  HttpFactory,
  HttpModule,
  Post,
  type HttpContext,
  type RouteContext,
} from "@sunxjs/http";
import { decodeMsgpack, encodeMsgpack, msgpack } from "../index.ts";

describe("@sunxjs/http-msgpack", () => {
  test("standard JSON requests execute with zero Promise overhead", () => {
    const mw = msgpack();
    expect(mw.sync).toBe(true);
    const fakeCtx = {
      method: "GET",
      headers: new Headers({ accept: "application/json" }),
    } as unknown as HttpContext;

    const raw = mw.handle(fakeCtx, (() => new Response('{"ok":true}')) as never);
    expect(raw instanceof Response).toBe(true);
    expect(raw instanceof Promise).toBe(false);
  });

  test("codec roundtrips primitives, integers, floats, strings, binary, dates, nested collections, and blocks __proto__", () => {
    const sample = {
      nil: null,
      boolT: true,
      boolF: false,
      fixPos: 42,
      fixNeg: -17,
      u8: 200,
      u16: 50_000,
      u32: 3_000_000_000,
      i8: -100,
      i16: -20_000,
      i32: -1_500_000_000,
      f64: 3.141592653589793,
      big: 9_223_372_036_854_775_000n,
      strShort: "hello 🚀",
      strMed: "x".repeat(200),
      strLong: "中".repeat(12_000),
      bin: new Uint8Array([0, 1, 2, 255]),
      ts32: new Date("2026-01-01T00:00:00.000Z"),
      ts64: new Date("2026-05-01T12:34:56.789Z"),
      ts96: new Date("1960-06-15T08:00:00.123Z"),
      list: Array.from({ length: 20 }, (_, i) => i),
      skipped: undefined,
    };

    const bytes = encodeMsgpack(sample);
    const decoded = decodeMsgpack(bytes) as Record<string, unknown>;
    expect(decoded.nil).toBeNull();
    expect(decoded.boolT).toBe(true);
    expect(decoded.boolF).toBe(false);
    expect(decoded.fixPos).toBe(42);
    expect(decoded.fixNeg).toBe(-17);
    expect(decoded.u8).toBe(200);
    expect(decoded.u16).toBe(50_000);
    expect(decoded.u32).toBe(3_000_000_000);
    expect(decoded.i8).toBe(-100);
    expect(decoded.i16).toBe(-20_000);
    expect(decoded.i32).toBe(-1_500_000_000);
    expect(decoded.f64).toBeCloseTo(3.141592653589793, 12);
    expect(decoded.big).toBe(9_223_372_036_854_775_000n);
    expect(decoded.strShort).toBe("hello 🚀");
    expect(decoded.strMed).toBe("x".repeat(200));
    expect(decoded.strLong).toBe("中".repeat(12_000));
    expect(decoded.bin).toEqual(new Uint8Array([0, 1, 2, 255]));
    expect((decoded.ts32 as Date).toISOString()).toBe("2026-01-01T00:00:00.000Z");
    expect((decoded.ts64 as Date).toISOString()).toBe("2026-05-01T12:34:56.789Z");
    expect((decoded.ts96 as Date).toISOString()).toBe("1960-06-15T08:00:00.123Z");
    expect(decoded.list).toEqual(Array.from({ length: 20 }, (_, i) => i));
    expect("skipped" in decoded).toBe(false);

    // Prototype pollution check: map with "__proto__": { polluted: true }
    const malicious = new Uint8Array([
      0x82, // fixmap(2)
      0xa9,
      ...new TextEncoder().encode("__proto__"),
      0x81,
      0xa8,
      ...new TextEncoder().encode("polluted"),
      0xc3,
      0xa2,
      ...new TextEncoder().encode("ok"),
      0x01,
    ]);
    const clean = decodeMsgpack(malicious) as Record<string, unknown>;
    expect(clean).toEqual({ ok: 1 });
    expect(({} as { polluted?: unknown }).polluted).toBeUndefined();
  });

  test("decodes inbound application/msgpack into validated route body and negotiates compact application/msgpack responses", async () => {
    const orderSchema = createSchemaAdapter<{ sku: string; qty: number }>((val) => {
      if (
        val &&
        typeof val === "object" &&
        typeof (val as { sku?: unknown }).sku === "string" &&
        typeof (val as { qty?: unknown }).qty === "number"
      ) {
        return { value: val as { sku: string; qty: number } };
      }
      return { issues: [{ message: "invalid order" }] };
    });

    const createOrderRoute = defineRouteSchemas({
      path: "/orders",
      body: orderSchema,
    });

    @Controller("/api")
    class OrderController {
      @Post(createOrderRoute)
      create(input: RouteContext<typeof createOrderRoute>) {
        return { created: true, sku: input.body.sku, total: input.body.qty * 10 };
      }

      @Get("/orders")
      list() {
        return { items: [{ id: 1, name: "Sunx" }] };
      }
    }

    @Module({
      imports: [
        HttpModule.forRoot({
          controllers: [OrderController],
          middleware: [msgpack({ maxBytes: 1024 })],
        }),
      ],
      providers: [OrderController],
    })
    class AppModule {}

    const app = await HttpFactory.create(AppModule);

    // 1. Inbound + Outbound MessagePack roundtrip
    const payload = encodeMsgpack({ sku: "SUNX-PRO", qty: 3 });
    const res = await app.inject({
      method: "POST",
      path: "/api/orders",
      headers: {
        "content-type": "application/msgpack",
        accept: "application/msgpack",
      },
      body: payload,
    });
    expect(res.status).toBe(201);
    expect(res.headers.get("content-type")).toBe("application/msgpack");
    expect(res.headers.get("vary")).toContain("Accept");
    const bodyBytes = new Uint8Array(await res.arrayBuffer());
    expect(decodeMsgpack(bodyBytes)).toEqual({ created: true, sku: "SUNX-PRO", total: 30 });

    // 2. Standard JSON request stays untouched JSON
    const jsonRes = await app.inject({
      method: "GET",
      path: "/api/orders",
      headers: { accept: "application/json" },
    });
    expect(jsonRes.status).toBe(200);
    expect(jsonRes.headers.get("content-type")).toContain("application/json");
    expect(await jsonRes.json()).toEqual({ items: [{ id: 1, name: "Sunx" }] });

    // 3. Malformed MessagePack -> 400, oversized -> 413
    const bad = await app.inject({
      method: "POST",
      path: "/api/orders",
      headers: { "content-type": "application/msgpack" },
      body: new Uint8Array([0xc1]),
    });
    expect(bad.status).toBe(400);

    const huge = await app.inject({
      method: "POST",
      path: "/api/orders",
      headers: { "content-type": "application/msgpack" },
      body: encodeMsgpack({ sku: "X".repeat(2048), qty: 1 }),
    });
    expect(huge.status).toBe(413);

    await app.close();
  });

  test("validates options eagerly", () => {
    expect(() => msgpack({ maxBytes: 0 })).toThrow(HttpDefinitionError);
    expect(() => msgpack({ maxDepth: -1 })).toThrow(HttpDefinitionError);
    expect(() => msgpack({ unknown: true } as never)).toThrow(HttpDefinitionError);
  });
});
