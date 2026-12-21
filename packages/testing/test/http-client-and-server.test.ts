import { describe, expect, test } from "bun:test";
import { Injectable } from "@sunxjs/core";
import {
  Controller,
  Get,
  OnMessage,
  Post,
  WebSocket,
  json,
  type HttpContext,
  type SocketContext,
} from "@sunxjs/http";
import { createTestServer, request, Test, TestingAssertionError } from "../index.ts";

@Injectable()
@Controller("/items")
class ItemsController {
  @Get("/")
  list(ctx: HttpContext) {
    return {
      tag: ctx.query.get("tag"),
      auth: ctx.headers.get("authorization"),
      ip: ctx.ip ?? null,
    };
  }

  @Post("/")
  async create(ctx: HttpContext) {
    const body = (await ctx.request.json()) as { name: string };
    return json(
      { id: "item_1", name: body.name },
      { status: 201, headers: { "x-created": "yes" } },
    );
  }

  @Post("/login")
  login() {
    const headers = new Headers();
    headers.append("set-cookie", "sid=abc123; Path=/; HttpOnly");
    headers.append("set-cookie", "theme=dark; Path=/");
    return json({ ok: true }, { status: 200, headers });
  }

  @Get("/me")
  me(ctx: HttpContext) {
    return {
      cookie: ctx.headers.get("cookie") ?? "",
      auth: ctx.headers.get("authorization") ?? "",
    };
  }

  @Post("/logout")
  logout() {
    const headers = new Headers();
    headers.append("set-cookie", "sid=; Max-Age=0; Path=/");
    return json({ ok: true }, { status: 200, headers });
  }
}

@Injectable()
@WebSocket("/ws")
class EchoGateway {
  @OnMessage()
  onMessage(ctx: SocketContext, message: string | Buffer) {
    ctx.send(`echo:${String(message)}`);
  }
}

describe("request(), request.agent(), and createTestServer()", () => {
  test("drives zero-port HTTP assertions and reports TestingAssertionError on mismatch", async () => {
    await using app = await Test.createTestingModule({
      controllers: [ItemsController],
      http: { server: { trustedProxies: ["10.0.0.1"] } },
    }).compile();

    await request(app)
      .get("/items")
      .query({ tag: "alpha" })
      .bearer("tok_123")
      .set("x-forwarded-for", "203.0.113.5, 10.0.0.1")
      .remoteAddress("10.0.0.1")
      .expect(200)
      .expectHeader("content-type", /application\/json/)
      .expectJson({ tag: "alpha", auth: "Bearer tok_123", ip: "203.0.113.5" });

    const created = await request(app)
      .post("/items")
      .send({ name: "Widget" })
      .expect(201, { id: "item_1", name: "Widget" })
      .expect("x-created", "yes");
    expect(created.json()).toEqual({ id: "item_1", name: "Widget" });

    // Assertion failures produce TestingAssertionError with expected/actual
    await expect(request(app).get("/items").expect(404)).rejects.toThrow(TestingAssertionError);
    await expect(request(app).get("/items").expectJson({ tag: "wrong" })).rejects.toThrow(
      TestingAssertionError,
    );
    await expect(request(app).get("/items").expectHeader("x-missing")).rejects.toThrow(
      TestingAssertionError,
    );
  });

  test("persists Set-Cookie across requests in request.agent() and clears on Max-Age=0", async () => {
    await using app = await Test.createTestingModule({
      controllers: [ItemsController],
    }).compile();

    const agent = request.agent(app).bearer("agent-token");

    await agent
      .post("/items/login")
      .expect(200)
      .expect("set-cookie", /sid=abc123/)
      .expectCookie("sid", "abc123")
      .expectCookie("theme", "dark");

    expect(agent.getCookie("sid")).toBe("abc123");

    await agent
      .get("/items/me")
      .expect(200)
      .expectJson((data: { cookie: string; auth: string }) => {
        expect(data.cookie).toContain("sid=abc123");
        expect(data.cookie).toContain("theme=dark");
        expect(data.auth).toBe("Bearer agent-token");
      });

    await agent.post("/items/logout").expect(200);
    expect(agent.getCookie("sid")).toBeUndefined();
    expect(agent.getCookie("theme")).toBe("dark");
  });

  test("starts ephemeral live TestServer for HTTP and WebSocket round-trip", async () => {
    await using app = await Test.createTestingModule({
      controllers: [ItemsController],
      gateways: [EchoGateway],
    }).compile();

    await using server = await createTestServer(app);
    expect(server.port).toBeGreaterThan(0);

    await server
      .request()
      .post("/items")
      .send({ name: "Live" })
      .expect(201, { id: "item_1", name: "Live" });

    const reply = await new Promise<string>((resolve, reject) => {
      const ws = new globalThis.WebSocket(server.wsUrl("/ws"));
      ws.onopen = () => ws.send("ping");
      ws.onmessage = (event) => {
        resolve(String(event.data));
        ws.close();
      };
      ws.onerror = () => reject(new Error("WebSocket error"));
    });
    expect(reply).toBe("echo:ping");

    // Closing TestServer must close only the HTTP listener, not stop the external TestingApp.
    await server.close();
    expect(app.state).toBe("running");
    await expect(fetch(server.httpUrl("/items"))).rejects.toThrow();
  });

  test("encodes UTF-8 basicAuth, serializes JSON null, and preserves ArrayBuffer views as binary", async () => {
    const handler = async (req: Request): Promise<Response> => {
      const auth = req.headers.get("authorization");
      const contentType = req.headers.get("content-type");
      const buf = new Uint8Array(await req.arrayBuffer());
      return new Response(
        JSON.stringify({
          auth,
          contentType,
          text: new TextDecoder().decode(buf),
          bytes: [...buf],
        }),
        { headers: { "content-type": "application/json" } },
      );
    };

    const basic = await request(handler).get("/auth").basicAuth("用户", "p@ss🚀").expect(200);
    expect(basic.json().auth).toBe(
      `Basic ${Buffer.from("用户:p@ss🚀", "utf8").toString("base64")}`,
    );

    const nullJson = await request(handler).post("/null").send(null).expect(200);
    expect(nullJson.json().contentType).toContain("application/json");
    expect(nullJson.json().text).toBe("null");

    const view = new Uint16Array([0x0102, 0x0304]);
    const bin = await request(handler)
      .post("/bin")
      .type("application/octet-stream")
      .send(view)
      .expect(200);
    expect(bin.json().contentType).toBe("application/octet-stream");
    expect(bin.json().bytes).toEqual([...new Uint8Array(view.buffer)]);
  });
});
