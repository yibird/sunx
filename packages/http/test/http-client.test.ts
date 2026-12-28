import { expect, test } from "bun:test";
import { defineModule } from "@sunxjs/core";
import { z } from "zod";
import { defineController, HttpFactory, HttpModule } from "../index.ts";
import { createHttpClient, defineHttpContract, HttpClientError } from "../src/client.ts";

const UserSchema = z.object({
  id: z.string(),
  name: z.string(),
});

const contract = defineHttpContract({
  listUsers: {
    method: "GET",
    path: "/users",
    query: z.object({
      role: z.string().optional(),
      tag: z.array(z.string()).optional(),
      ignored: z.string().optional(),
    }),
    response: z.array(UserSchema),
  },
  getUser: {
    method: "GET",
    path: "/users/:id",
    response: UserSchema,
  },
  createUser: {
    method: "POST",
    path: "/users",
    body: z.object({ name: z.string() }),
    response: UserSchema,
  },
  deleteUser: {
    method: "DELETE",
    path: "/users/:id",
  },
  plain: {
    method: "GET",
    path: "/plain",
    response: z.string(),
  },
  bytes: {
    method: "GET",
    path: "/bytes",
  },
});

test("createHttpClient calls Sunx routes end-to-end via both app.inject() and live TCP", async () => {
  const UsersCtrl = defineController({ name: "UsersCtrl", path: "/" }, (r) => {
    r.get("/users", (ctx) => {
      const role = ctx.query.get("role");
      const tags = ctx.query.getAll("tag");
      const ignored = ctx.query.has("ignored");
      return [
        {
          id: "1",
          name: `${role ?? "all"}:${tags.join(",")}:${ignored ? "has" : "none"}`,
        },
      ];
    });
    r.get("/users/:id", ({ params }) => {
      if (params.id === "missing") {
        return new Response(JSON.stringify({ error: "not found" }), {
          status: 404,
          headers: { "content-type": "application/json" },
        });
      }
      return { id: params.id, name: "Grace" };
    });
    r.post("/users", { body: z.object({ name: z.string() }) }, ({ valid }) => ({
      id: "2",
      name: valid.body.name,
    }));
    r.delete("/users/:id", () => new Response(null, { status: 204 }));
    r.get("/plain", () => "hello-text");
    r.get(
      "/bytes",
      () =>
        new Response(new Uint8Array([10, 20, 30]), {
          headers: { "content-type": "application/octet-stream" },
        }),
    );
  });

  await using app = await HttpFactory.create(
    defineModule({
      name: "ClientMod",
      imports: [
        HttpModule.forRoot({
          logRoutes: false,
          banner: false,
          session: false,
          server: { port: 0, hostname: "127.0.0.1" },
        }),
      ],
      providers: [UsersCtrl],
    }),
    { logger: false },
  );

  // Zero-port inject mode
  const injectClient = createHttpClient(contract, {
    baseUrl: "http://sunx.local/",
    fetch: (req) => app.inject(req),
  });

  const list = await injectClient.listUsers({
    query: { role: "admin", tag: ["a", "b"], ignored: undefined },
  });
  expect(list.status).toBe(200);
  expect(list.data).toEqual([{ id: "1", name: "admin:a,b:none" }]);

  // URL-encoded special characters in :param
  const encodedUser = await injectClient.getUser({ params: { id: "a/b c" } });
  expect(encodedUser.data).toEqual({ id: "a/b c", name: "Grace" });

  // 204, text/plain, and application/octet-stream parsing
  const del = await injectClient.deleteUser({ params: { id: "u-1" } });
  expect(del.status).toBe(204);
  expect(del.data).toBeUndefined();

  expect((await injectClient.plain()).data).toBe("hello-text");
  const bin = await injectClient.bytes();
  expect([...(bin.data as Uint8Array)]).toEqual([10, 20, 30]);

  // Missing required path param fails eagerly
  await expect(
    (injectClient.getUser as (i: unknown) => Promise<unknown>)({ params: {} }),
  ).rejects.toThrow(TypeError);

  await expect(injectClient.getUser({ params: { id: "missing" } })).rejects.toBeInstanceOf(
    HttpClientError,
  );

  // Live TCP round-trip
  const srv = await app.listen(0);
  const liveClient = createHttpClient(contract, { baseUrl: srv.url! });
  const created = await liveClient.createUser({ body: { name: "Linus" } });
  expect(created.status).toBe(201);
  expect(created.data).toEqual({ id: "2", name: "Linus" });
});

test("createHttpClient supports throwOnError: false, hooks, and AbortSignal", async () => {
  const seen: string[] = [];
  const client = createHttpClient(contract, {
    baseUrl: "http://sunx.local",
    throwOnError: false,
    headers: () => ({ "x-token": "secret" }),
    onRequest: (req) => {
      seen.push(`req:${req.headers.get("x-token")}`);
    },
    onResponse: (res) => {
      seen.push(`res:${res.status}`);
    },
    fetch: async (req) => {
      if (req.signal.aborted) throw new Error("aborted");
      return new Response(JSON.stringify({ message: "boom" }), {
        status: 500,
        headers: { "content-type": "application/json" },
      });
    },
  });

  const res = await client.getUser({ params: { id: "1" } });
  expect(res.ok).toBe(false);
  expect(res.status).toBe(500);
  expect(res.data as unknown).toEqual({ message: "boom" });
  expect(seen).toEqual(["req:secret", "res:500"]);

  const ac = new AbortController();
  ac.abort();
  await expect(client.getUser({ params: { id: "1" }, signal: ac.signal })).rejects.toThrow(
    "aborted",
  );
});
