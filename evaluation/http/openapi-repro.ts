import assert from "node:assert/strict";
import { defineController, HttpFactory, HttpModule } from "@sunxjs/http";
import { OpenApiModule } from "@sunxjs/openapi";
import { z } from "zod";
import { MappedRoutes, mappedCases } from "./contracts.ts";
import { createUsers } from "./users.ts";

const statuses = [204, 205, 304];
const Reset = defineController("/reset", (r) => {
  for (const status of statuses) {
    r.get(`/${status}`, { status, response: z.object({ ok: z.boolean() }) }, () => ({ ok: true }));
  }
});
const Org = defineController("/org/:id", (r) => {
  r.get("/info", (ctx) => ctx.params.id satisfies string);
  r.get(
    "/busy",
    {
      status: 400,
      query: z.object({ q: z.string() }),
      response: { 400: z.string() },
      responseMode: "validate",
    },
    () => "busy",
  );
});
await using app = await HttpFactory.create(
  {
    providers: [Reset, MappedRoutes, Org],
    imports: [
      HttpModule.forRoot({ server: { hostname: "127.0.0.1", port: 0 } }),
      OpenApiModule.forRoot({ title: "Reset", version: "1.0.0" }),
    ],
  },
  { logger: false },
);
const server = await app.listen();
const spec = (await (await app.inject("/openapi.json")).json()) as {
  paths: Record<string, any>;
  components: { schemas: { ValidationError: z.core.JSONSchema.JSONSchema } };
};
const mismatches: number[] = [];
for (const status of statuses) {
  const path = `/reset/${status}`;
  const entry = spec.paths[path].get.responses[status];
  for (const res of [await app.inject(path), await fetch(new URL(path, server.url!))]) {
    assert.equal(res.status, status);
    assert.equal(await res.text(), "");
  }
  console.log(status, "bytes=0", "declared:", Object.keys(entry.content ?? {}));
  if (entry.content !== undefined) mismatches.push(status);
}

for (const [method, path, status, expected] of mappedCases) {
  const responses = spec.paths[path][method.toLowerCase()].responses;
  assert.deepEqual(Object.keys(responses), ["200", "201", "202", "400"]);
  for (const [, , code, body] of mappedCases) {
    const schema = responses[code].content["application/json"].schema;
    assert.deepEqual(schema.required, Object.keys(body));
    for (const [key, value] of Object.entries(body)) {
      assert.equal(schema.properties[key].type, typeof value);
    }
  }
  const declared = z.fromJSONSchema(responses[status].content["application/json"].schema);
  for (const res of [
    await app.inject({ method, path }),
    await fetch(new URL(path, server.url!), { method }),
  ]) {
    assert.equal(res.status, status);
    assert.equal(res.headers.get("content-type")?.split(";")[0], "application/json");
    const payload = await res.json();
    assert.deepEqual(payload, expected);
    declared.parse(payload);
  }
  console.log(method, path, status, "matches OpenAPI over inject and TCP");
}

const busy = spec.paths["/org/{id}/busy"].get.responses[400].content["application/json"].schema;
const [business, validation] = busy.anyOf;
assert.equal(business.type, "string");
assert.equal(validation.$ref, "#/components/schemas/ValidationError");
const validationSchema = spec.components.schemas.ValidationError;
for (const live of [false, true]) {
  const get = (path: string) => (live ? fetch(new URL(path, server.url!)) : app.inject(path));
  assert.equal(await (await get("/org/acme/info")).text(), "acme");
  for (const [suffix, schema] of [
    ["?q=1", business],
    ["", validationSchema],
  ] as const) {
    const res = await get(`/org/acme/busy${suffix}`);
    assert.equal(res.status, 400);
    z.fromJSONSchema(schema).parse(await res.json());
  }
}
console.log("Controller prefix and both 400 schemas match over inject and TCP");

const password = crypto.randomUUID();
await using directory = await createUsers(() => {}, await Bun.password.hash(password));
for (const url of [undefined, (await directory.listen()).url]) {
  const request = (path: string, init?: RequestInit) => {
    const req = new Request(new URL(path, url ?? "http://localhost").href, init);
    return url ? fetch(req) : directory.inject(req);
  };
  const { paths } = (await (await request("/openapi.json")).json()) as {
    paths: Record<string, any>;
  };
  const headers = { "content-type": "application/json" };
  const invalid = await request("/auth/register", { method: "POST", headers, body: "{}" });
  assert.equal(invalid.status, 400);
  assert.equal(invalid.headers.get("content-type")?.split(";")[0], "application/json");
  const schema = paths["/auth/register"].post.responses[400].content["application/json"].schema;
  assert.deepEqual(schema.required, ["error"]);
  assert.deepEqual(schema.properties.error.required, ["status", "message"]);
  const payload = await invalid.json();
  assert.deepEqual(payload, { error: { status: 400, message: "Request validation failed" } });
  z.fromJSONSchema(schema).parse(payload);

  const login = await request("/auth/login", {
    method: "POST",
    headers,
    body: JSON.stringify({ email: "ops@example.org", password }),
  });
  assert.equal(login.status, 200);
  const { data } = (await login.json()) as { data: { token: string } };
  const auth = { authorization: `Bearer ${data.token}` };
  const body = new FormData();
  const note = new File(["项目 A"], "note.txt", { type: "text/plain" });
  body.append("note", note);
  const upload = await request("/users/note", { method: "POST", headers: auth, body });
  assert.equal(upload.status, 201);
  const download = await request("/users/note", { headers: auth });
  assert.equal(download.status, 200);
  assert.deepEqual(paths["/users/note"].get.responses[200].content, {
    "text/plain": { schema: { type: "string", format: "binary" } },
  });
  assert.equal(download.headers.get("content-type")?.split(";")[0], note.type);
  assert.equal(download.headers.get("content-disposition"), "attachment; filename=note.txt");
  assert.deepEqual(await download.bytes(), await note.bytes());
  console.log(url ? "tcp" : "inject", "custom 400 and note download match OpenAPI");
}
assert.deepEqual(mismatches, [], "OpenAPI must not advertise content for bodyless HTTP statuses");
