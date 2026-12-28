import { expect, test } from "bun:test";
import { createAuthApp, hashPassword, verifyPassword } from "../src/index.ts";

test("auth supports password hashing, login, signed cookie, ALS, and wildcard RBAC", async () => {
  const hash = await hashPassword("super-secret-pw");
  expect(await verifyPassword("super-secret-pw", hash)).toBe(true);
  expect(await verifyPassword("wrong", hash)).toBe(false);

  await using app = await createAuthApp();
  await app.bootstrap();

  expect((await app.inject("/invoices/me")).status).toBe(401);

  const memberLogin = (await (
    await app.inject({
      method: "POST",
      path: "/invoices/login",
      json: { userId: "u-1", role: "member" },
    })
  ).json()) as { token: string };

  const me = (await (
    await app.inject({
      path: "/invoices/me",
      headers: { authorization: `Bearer ${memberLogin.token}` },
    })
  ).json()) as { userId: string; tenantId: string; alsMatch: boolean };
  expect(me).toEqual({ userId: "u-1", tenantId: "t-1", alsMatch: true });

  // Member lacks invoice:write -> 403
  expect(
    (
      await app.inject({
        method: "POST",
        path: "/invoices/refund",
        headers: { authorization: `Bearer ${memberLogin.token}` },
      })
    ).status,
  ).toBe(403);

  // Admin has wildcard invoice:* -> 201
  const adminLogin = (await (
    await app.inject({
      method: "POST",
      path: "/invoices/login",
      json: { userId: "u-admin", role: "admin" },
    })
  ).json()) as { token: string };
  expect(
    (
      await app.inject({
        method: "POST",
        path: "/invoices/refund",
        headers: { authorization: `Bearer ${adminLogin.token}` },
      })
    ).status,
  ).toBe(201);
});
