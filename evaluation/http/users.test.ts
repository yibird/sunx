import { expect, test } from "bun:test";
import { createUsers, type Entry } from "./users.ts";

for (const transport of ["inject", "tcp"]) {
  test(`directory: registration through deletion, ${transport}`, async () => {
    const logs: Entry[] = [];
    const adminPass = crypto.randomUUID();
    await using app = await createUsers(
      (entry) => logs.push(entry),
      await Bun.password.hash(adminPass),
    );
    const url = transport === "tcp" ? (await app.listen()).url : undefined;
    let count = 0;
    async function request(
      path: string,
      status: number,
      method = "GET",
      body?: object,
      token?: string,
    ) {
      const headers = new Headers({
        "x-client": "web",
        origin: "https://example.org",
        cookie: "locale=zh",
      });
      if (token) headers.set("authorization", `Bearer ${token}`);
      const data = body instanceof FormData ? body : JSON.stringify(body);
      if (typeof data === "string") headers.set("content-type", "application/json");
      const req = new Request(new URL(path, url ?? "http://localhost").href, {
        method,
        headers,
        ...(data === undefined ? {} : { body: data }),
      });
      const res = url ? await fetch(req) : await app.inject(req);
      expect(res.status, `${method} ${path}`).toBe(status);
      expect(logs).toHaveLength(++count);
      expect(logs.at(-1)?.status).toBe(status);
      expect(logs.at(-1)?.id).toBeString();
      expect(res.headers.get("x-request-id")).toBe(logs.at(-1)!.id ?? null);
      if (status >= 400) {
        expect(res.headers.get("content-type")?.split(";")[0]).toBe("application/json");
        const message = status === 400 ? "Request validation failed" : expect.any(String);
        expect(await res.clone().json()).toEqual({ error: { status, message } });
      }
      return res;
    }
    const { paths } = (await (await request("/openapi.json", 200)).json()) as {
      paths: Record<string, any>;
    };
    expect(Object.keys(paths)).toHaveLength(7);
    const updates = paths["/users/{id}"];
    const notes = paths["/users/note"];
    for (const operation of [
      paths["/auth/register"].post,
      paths["/auth/login"].post,
      paths["/users"].get,
      updates.put,
      updates.patch,
      notes.post,
    ]) {
      const schema = operation.responses[400].content["application/json"].schema;
      expect(schema.required).toEqual(["error"]);
      expect(schema.properties.error).toMatchObject({
        type: "object",
        required: ["status", "message"],
        properties: { status: { const: 400 }, message: { type: "string" } },
      });
    }
    for (const operation of [
      paths["/users/me"].get,
      paths["/users/preferences"].get,
      updates.delete,
      notes.get,
    ]) {
      expect(operation.responses[400]).toBeUndefined();
    }
    expect(notes.get.responses[200].content).toEqual({
      "text/plain": { schema: { type: "string", format: "binary" } },
    });
    for (const status of [413, 415]) {
      expect(notes.post.responses[status]).toBeDefined();
      expect(notes.get.responses[status]).toBeUndefined();
    }
    expect(paths["/auth/login"].post.responses[201]).toBeUndefined();
    const meDoc = paths["/users/me"].get;
    const meSchema = meDoc.responses[200].content["application/json"].schema;
    expect(meSchema.properties.data.required).toContain("email");
    expect(meDoc.security).toEqual([{ bearerAuth: [] }]);
    const upload = notes.post.requestBody.content["multipart/form-data"].schema;
    expect(upload.properties.note.format).toBe("binary");
    await request("/missing", 404);
    await request("/users/me", 401);
    await request("/auth/register", 400, "POST", { email: "missing fields" });
    await request("/auth/login", 400, "POST", {});
    const credentials = { email: "member@example.org", password: crypto.randomUUID() };
    const registration = { ...credentials, name: " Ada ", locale: "zh" };
    const created = await request("/auth/register", 201, "POST", registration);
    expect(created.headers.get("access-control-allow-origin")).toBe("https://example.org");
    const {
      data: { id },
    } = (await created.json()) as { data: { id: string } };
    expect(id).toBeString();
    await request("/auth/register", 409, "POST", registration);
    const login = await request("/auth/login", 200, "POST", credentials);
    expect(login.headers.get("set-cookie")).toContain("locale=zh");
    const {
      data: { token },
    } = (await login.json()) as { data: { token: string } };
    expect(token.split(".")).toHaveLength(3);
    const me = await request("/users/me", 200, "GET", undefined, token);
    expect(await me.json()).toEqual({
      data: { id, name: "Ada", email: credentials.email, locale: "zh" },
    });
    const prefs = await request("/users/preferences", 200, "GET", undefined, token);
    expect(await prefs.json()).toEqual({
      data: { id: prefs.headers.get("x-request-id"), locale: "zh", client: "web" },
    });
    await request("/users?limit=1", 403, "GET", undefined, token);
    const admin = await request("/auth/login", 200, "POST", {
      email: "ops@example.org",
      password: adminPass,
    });
    const {
      data: { token: ops },
    } = (await admin.json()) as { data: { token: string } };
    const list = await request("/users?limit=1", 200, "GET", undefined, ops);
    expect(((await list.json()) as { data: unknown[] }).data).toHaveLength(1);
    await request("/users?limit=0", 400, "GET", undefined, ops);
    await request(`/users/${id}`, 403, "PATCH", { name: "Other" }, ops);
    await request(`/users/${id}`, 400, "PUT", { name: "New" }, token);
    await request(`/users/${id}`, 400, "PATCH", { name: " " }, token);
    await request(`/users/${id}`, 200, "PUT", { name: "New", locale: "en" }, token);
    const patch = await request(`/users/${id}`, 200, "PATCH", { name: "Lin" }, token);
    expect(await patch.json()).toMatchObject({ data: { name: "Lin", locale: "en" } });
    const file = (text: string, type = "text/plain") => {
      const form = new FormData();
      form.append("note", new File([text], "test.txt", { type }));
      return form;
    };
    await request("/users/note", 404, "GET", undefined, token);
    const invalidNote = new FormData();
    invalidNote.append("note", "not a file");
    await request("/users/note", 400, "POST", invalidNote, token);
    await request("/users/note", 415, "POST", file("{}", "application/json"), token);
    await request("/users/note", 413, "POST", file("x".repeat(1025)), token);
    await request("/users/note", 201, "POST", file("项目 A"), token);
    const download = await request("/users/note", 200, "GET", undefined, token);
    expect(download.headers.get("content-type")?.split(";")[0]).toBe("text/plain");
    expect(download.headers.get("content-disposition")).toBe("attachment; filename=note.txt");
    expect(await download.text()).toBe("项目 A");
    const removed = await request(`/users/${id}`, 200, "DELETE", undefined, token);
    expect(await removed.json()).toEqual({ data: { deleted: true } });
    expect(new Set(logs.map((l) => l.id)).size).toBe(count);
    expect(app.server.activeRequests).toBe(0);
  }, 15000);
}
