import { describe, expect, test } from "bun:test";
import { defineModule, Injectable } from "@sunxjs/core";
import {
  BadRequestError,
  defineController,
  ErrorFilter,
  HttpFactory,
  HttpModule,
  type HttpContext,
  type HttpMiddleware,
  type HttpSettledEvent,
} from "../index.ts";
import { z } from "zod";

describe("HTTP dispatch behavior matrix (M10 regression gate)", () => {
  test("covers method dispatch, HEAD fallback, unregistered methods, sync/async middleware order, validation/response modes, ErrorFilter/cookies, onSettled, and drain exemption", async () => {
    const order: string[] = [];
    const settled: HttpSettledEvent[] = [];
    let markSlowEntered!: () => void;
    const slowEntered = new Promise<void>((resolve) => {
      markSlowEntered = resolve;
    });
    let releaseSlow!: () => void;
    const slowGate = new Promise<void>((resolve) => {
      releaseSlow = resolve;
    });

    @Injectable()
    class MatrixErrorFilter extends ErrorFilter {
      override async handleError(error: unknown, ctx: HttpContext): Promise<Response> {
        if (error instanceof Error && error.message === "throw-raw-response") {
          return new Response("custom-raw", { status: 418, headers: { "x-filter": "raw" } });
        }
        const res = await super.handleError(error, ctx);
        const headers = new Headers(res.headers);
        headers.set("x-filter", "matrix");
        return new Response(res.body, {
          status: res.status,
          statusText: res.statusText,
          headers,
        });
      }
    }

    const globalSyncMw: HttpMiddleware<true> = {
      name: "global-sync",
      sync: true,
      drainExemptPaths: ["/livez"],
      handle(ctx, next) {
        order.push(`global-sync:${ctx.method}:${ctx.path}`);
        const res = next();
        if (res instanceof Response) {
          res.headers.set("x-global", "1");
          return res;
        }
        return res.then((r) => {
          const headers = new Headers(r.headers);
          headers.set("x-global", "1");
          return new Response(r.body, { status: r.status, statusText: r.statusText, headers });
        });
      },
    };

    const globalAsyncMw: HttpMiddleware = {
      name: "global-async",
      async handle(ctx, next) {
        order.push(`global-async:${ctx.path}`);
        if (ctx.headers.get("x-short-circuit") === "1") {
          return ctx.text("short-circuited", { status: 200 });
        }
        return await next();
      },
    };

    const ctrlMw: HttpMiddleware<true> = {
      sync: true,
      handle(_ctx, next) {
        order.push("ctrl");
        return next();
      },
    };

    const methodMw: HttpMiddleware<true> = {
      sync: true,
      handle(_ctx, next) {
        order.push("method");
        return next();
      },
    };

    const itemSchema = z.object({ id: z.number(), name: z.string() });
    const statusSchemas = {
      200: z.object({ ok: z.boolean() }),
      201: z.object({ created: z.string() }),
    };

    const MatrixController = defineController({ path: "/m", middleware: [ctrlMw] }, (r) => {
      r.get("/hello", { middleware: [methodMw] }, () => ({ hello: "world" }));
      r.post("/items", () => ({ created: true }));
      r.put("/items/:id", (ctx) => ({ method: "PUT", id: ctx.params.id }));
      r.patch("/items/:id", (ctx) => ({ method: "PATCH", id: ctx.params.id }));
      r.delete("/items/:id", () => null); // 204 empty
      r.get("/files/*", (ctx) => ({ wildcard: ctx.params["*"] }));
      r.get(
        "/strip",
        { response: itemSchema, responseMode: "strip" },
        () => ({ id: 1, name: "ok", secret: "must-strip" }) as never,
      );
      r.post(
        "/validate",
        {
          body: z.object({ title: z.string().min(1) }),
          response: statusSchemas,
          responseMode: "validate",
        },
        (ctx) => ({ created: ctx.body.title }),
      );
      r.get("/empty-205", { status: 205 }, () => ({ ignored: true }));
      r.get("/cookie-err", (ctx) => {
        ctx.cookies.set("err_trace", "yes", { path: "/" });
        throw new BadRequestError("bad-input");
      });
      r.get("/raw-err", () => {
        throw new Error("throw-raw-response");
      });
      r.get("/boom", () => {
        throw new Error("internal-secret-crash");
      });
      r.get("/slow", async () => {
        markSlowEntered();
        await slowGate;
        return { slow: true };
      });
    });

    const HealthController = defineController("/", (r) => {
      r.get("/livez", () => ({ alive: true }));
    });

    const app = await HttpFactory.create(
      defineModule({
        name: "DispatchMatrixRoot",
        providers: [MatrixErrorFilter, MatrixController, HealthController],
        imports: [
          HttpModule.forRoot({
            middleware: [globalSyncMw, globalAsyncMw],
            onError: MatrixErrorFilter,
            onSettled: (ev) => settled.push(ev),
            shutdown: { drainDelay: 0, timeout: 1_000 },
          }),
        ],
      }),
      { logger: false },
    );
    await app.bootstrap();

    try {
      // 1. GET + middleware execution order (global-sync -> global-async -> ctrl -> method)
      order.length = 0;
      const getRes = await app.inject("/m/hello");
      expect(getRes.status).toBe(200);
      expect(getRes.headers.get("x-global")).toBe("1");
      expect(await getRes.json()).toEqual({ hello: "world" });
      expect(order).toEqual([
        "global-sync:GET:/m/hello",
        "global-async:/m/hello",
        "ctrl",
        "method",
      ]);

      // 2. HEAD falls back to GET with empty body
      const headRes = await app.inject({ method: "HEAD", path: "/m/hello" });
      expect(headRes.status).toBe(200);
      expect(await headRes.text()).toBe("");

      // 3. POST default 201, PUT/PATCH params, DELETE -> 204, wildcard *
      const postRes = await app.inject({ method: "POST", path: "/m/items" });
      expect(postRes.status).toBe(201);
      expect(await postRes.json()).toEqual({ created: true });

      const putRes = await app.inject({ method: "PUT", path: "/m/items/42" });
      expect(putRes.status).toBe(200);
      expect(await putRes.json()).toEqual({ method: "PUT", id: "42" });

      const patchRes = await app.inject({ method: "PATCH", path: "/m/items/99" });
      expect(patchRes.status).toBe(200);
      expect(await patchRes.json()).toEqual({ method: "PATCH", id: "99" });

      const delRes = await app.inject({ method: "DELETE", path: "/m/items/42" });
      expect(delRes.status).toBe(204);
      expect(await delRes.text()).toBe("");

      const wildRes = await app.inject("/m/files/a/b/c.txt");
      expect(wildRes.status).toBe(200);
      expect(await wildRes.json()).toEqual({ wildcard: "a/b/c.txt" });

      // 4. Short-circuiting middleware skips controller & method
      order.length = 0;
      const scRes = await app.inject({
        method: "GET",
        path: "/m/hello",
        headers: { "x-short-circuit": "1" },
      });
      expect(scRes.status).toBe(200);
      expect(await scRes.text()).toBe("short-circuited");
      expect(order).toEqual(["global-sync:GET:/m/hello", "global-async:/m/hello"]);

      // 5. Unmatched route & unregistered custom HTTP method (PROPFIND) still traverse global middleware -> 404
      order.length = 0;
      const missRes = await app.inject({ method: "PROPFIND", path: "/no-such-route" });
      expect(missRes.status).toBe(404);
      expect(missRes.headers.get("x-global")).toBe("1");
      expect(order).toEqual(["global-sync:PROPFIND:/no-such-route", "global-async:/no-such-route"]);

      // 6. responseMode: strip & validate + input 400 + empty 205
      const stripRes = await app.inject("/m/strip");
      expect(stripRes.status).toBe(200);
      expect(await stripRes.json()).toEqual({ id: 1, name: "ok" });

      const valOk = await app.inject({
        method: "POST",
        path: "/m/validate",
        json: { title: "sunx" },
      });
      expect(valOk.status).toBe(201);
      expect(await valOk.json()).toEqual({ created: "sunx" });

      const valBad = await app.inject({
        method: "POST",
        path: "/m/validate",
        json: { title: "" },
      });
      expect(valBad.status).toBe(400);
      expect(valBad.headers.get("x-filter")).toBe("matrix");

      const res205 = await app.inject("/m/empty-205");
      expect(res205.status).toBe(205);
      expect(await res205.text()).toBe("");

      // 7. ErrorFilter: HttpError preserves cookies, custom thrown Response passes through, unexpected 500 masks message
      const cookieErr = await app.inject("/m/cookie-err");
      expect(cookieErr.status).toBe(400);
      expect(cookieErr.headers.get("set-cookie")).toContain("err_trace=yes");
      expect(cookieErr.headers.get("x-filter")).toBe("matrix");

      const rawErr = await app.inject("/m/raw-err");
      expect(rawErr.status).toBe(418);
      expect(await rawErr.text()).toBe("custom-raw");
      expect(rawErr.headers.get("x-filter")).toBe("raw");

      const boom = await app.inject("/m/boom");
      expect(boom.status).toBe(500);
      expect(await boom.text()).not.toContain("internal-secret-crash");

      // 8. onSettled observed every completed request exactly once with exact status & route
      const settledSummary = () =>
        settled.map((e) => ({
          method: e.method,
          path: e.path,
          status: e.status,
          route: e.route,
        }));
      const expectedBeforeDrain = [
        { method: "GET", path: "/m/hello", status: 200, route: "/m/hello" },
        { method: "HEAD", path: "/m/hello", status: 200, route: "/m/hello" },
        { method: "POST", path: "/m/items", status: 201, route: "/m/items" },
        { method: "PUT", path: "/m/items/42", status: 200, route: "/m/items/:id" },
        { method: "PATCH", path: "/m/items/99", status: 200, route: "/m/items/:id" },
        { method: "DELETE", path: "/m/items/42", status: 204, route: "/m/items/:id" },
        { method: "GET", path: "/m/files/a/b/c.txt", status: 200, route: "/m/files/*" },
        { method: "GET", path: "/m/hello", status: 200, route: "/m/hello" },
        { method: "PROPFIND", path: "/no-such-route", status: 404, route: undefined },
        { method: "GET", path: "/m/strip", status: 200, route: "/m/strip" },
        { method: "POST", path: "/m/validate", status: 201, route: "/m/validate" },
        { method: "POST", path: "/m/validate", status: 400, route: "/m/validate" },
        { method: "GET", path: "/m/empty-205", status: 205, route: "/m/empty-205" },
        { method: "GET", path: "/m/cookie-err", status: 400, route: "/m/cookie-err" },
        { method: "GET", path: "/m/raw-err", status: 418, route: "/m/raw-err" },
        { method: "GET", path: "/m/boom", status: 500, route: "/m/boom" },
      ];
      expect(settledSummary()).toEqual(expectedBeforeDrain);

      // 9. Graceful drain with deterministic enter/release signals (no sleep):
      //    normal route gets 503 while drainExemptPaths (/livez) still returns 200
      const inFlight = app.inject("/m/slow");
      await slowEntered;
      const draining = app.drain();
      const blocked = await app.inject("/m/hello");
      expect(blocked.status).toBe(503);
      const exempt = await app.inject("/livez");
      expect(exempt.status).toBe(200);
      expect(await exempt.json()).toEqual({ alive: true });
      releaseSlow();
      expect((await inFlight).status).toBe(200);
      await draining;

      expect(settledSummary()).toEqual([
        ...expectedBeforeDrain,
        { method: "GET", path: "/m/hello", status: 503, route: "/m/hello" },
        { method: "GET", path: "/livez", status: 200, route: "/livez" },
        { method: "GET", path: "/m/slow", status: 200, route: "/m/slow" },
      ]);
    } finally {
      await app.close();
    }
  });
});
