import { expect, test } from "bun:test";
import { createApp } from "../src/index.ts";

test("basic-auth challenges unauthenticated requests and attaches authenticated user", async () => {
  await using app = await createApp();
  const unauth = await app.inject("/admin");
  expect(unauth.status).toBe(401);
  expect(unauth.headers.get("www-authenticate")).toContain("Admin");

  const token = Buffer.from("admin:s3cr3t").toString("base64");
  const ok = await app.inject({ path: "/admin", headers: { authorization: `Basic ${token}` } });
  expect(ok.status).toBe(200);
  expect(await ok.json()).toEqual({ user: "admin" });
});
