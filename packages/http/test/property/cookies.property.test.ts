import { expect, test } from "bun:test";
import type { BunRequest } from "bun";
import * as fc from "fast-check";
import { CookieJar } from "../../src/cookies/index.ts";

const NUM_RUNS = 30;
const NAME = fc.stringMatching(/^[A-Za-z][A-Za-z0-9_-]{0,14}$/);
const VALUE = fc.stringMatching(/^[A-Za-z0-9._~-]{0,32}$/);
const SECRET = fc.stringMatching(/^[A-Za-z0-9_-]{8,24}$/);

function jar(cookieHeader?: string): CookieJar {
  return new CookieJar(
    new Request("http://localhost/", {
      headers: cookieHeader === undefined ? {} : { cookie: cookieHeader },
    }) as unknown as BunRequest,
  );
}

function sign(name: string, value: string, secret: string): string {
  const response = jar().setSigned(name, value, secret).apply(new Response("ok"));
  const header = response.headers.get("set-cookie");
  expect(header).not.toBeNull();
  return header!.split(";")[0]!;
}

test("signed cookie roundtrips and verifies across key rotation", () => {
  fc.assert(
    fc.property(NAME, VALUE, SECRET, SECRET, (name, value, current, previous) => {
      const pair = sign(name, value, current);
      expect(jar(pair).getSigned(name, current)).toBe(value);
      expect(jar(pair).getSigned(name, [current, previous])).toBe(value);
      expect(jar(pair).getSigned(name, previous)).toBeUndefined();
      expect(jar(pair).getSigned(name, [previous, current])).toBe(value);
      expect(jar(pair).getSigned(`${name}x`, current)).toBeUndefined();
    }),
    { numRuns: NUM_RUNS },
  );
});

test("an arbitrary single printable-character tamper is rejected", () => {
  fc.assert(
    fc.property(NAME, VALUE, SECRET, fc.nat({ max: 200 }), (name, value, secret, offset) => {
      const pair = sign(name, value, secret);
      const index = pair.indexOf("=") + 1 + (offset % Math.max(1, pair.length - name.length - 1));
      const char = pair[index];
      expect(char).toBeDefined();
      const replacement = char === "A" ? "B" : "A";
      const tampered = `${pair.slice(0, index)}${replacement}${pair.slice(index + 1)}`;
      if (tampered === pair) return;
      expect(jar(tampered).getSigned(name, secret)).toBeUndefined();
    }),
    { numRuns: NUM_RUNS },
  );
});

test("non-canonical base64url MAC encodings are rejected (signature malleability)", () => {
  // 32 字节的 base64url 末字符只有 4 个有效位；A(0) 与 B(1) 解码为相同字节。
  const secret = "canonical-secret-1234";
  const canonical = sign("sid", "value", secret);
  const last = canonical.at(-1)!;
  const alphabet = "ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789-_";
  for (const replacement of alphabet) {
    if (replacement === last) continue;
    const variant = canonical.slice(0, -1) + replacement;
    const decoded = Buffer.from(variant.slice(variant.indexOf(".") + 1), "base64url");
    if (decoded.toString("base64url") === variant.slice(variant.indexOf(".") + 1)) continue;
    expect(jar(variant).getSigned("sid", secret)).toBeUndefined();
  }
});

test("unsafe browser prefix and SameSite combinations are rejected", () => {
  const cases: Array<[string, Bun.CookieInit, boolean]> = [
    ["__Secure-a", { secure: false }, false],
    ["__Secure-a", { secure: true }, true],
    ["__Host-a", { secure: true, path: "/" }, true],
    ["__Host-a", { secure: false, path: "/" }, false],
    ["__Host-a", { secure: true, path: "/other" }, false],
    ["__Host-a", { secure: true, path: "/", domain: "example.com" }, false],
    ["plain", { sameSite: "none" }, false],
    ["plain", { sameSite: "none", secure: true }, true],
    ["plain", {}, true],
  ];
  for (const [name, options, accepted] of cases) {
    const jarUnderTest = jar();
    if (accepted) {
      expect(() => jarUnderTest.set(name, "value", options)).not.toThrow();
    } else {
      expect(() => jarUnderTest.set(name, "value", options)).toThrow();
    }
  }
});

test("same name with distinct paths coexists and later identical scope overwrites", () => {
  const jarUnderTest = jar();
  jarUnderTest.set("sid", "old", { path: "/" });
  jarUnderTest.set("sid", "new", { path: "/admin" });
  jarUnderTest.set("sid", "latest", { path: "/" });
  const response = jarUnderTest.apply(new Response("ok"));
  const cookies = response.headers.getSetCookie();
  expect(cookies).toHaveLength(2);
  expect(cookies.some((cookie) => /^sid=latest; path=\//i.test(cookie.trim()))).toBe(true);
  expect(cookies.some((cookie) => /^sid=new; path=\/admin/i.test(cookie.trim()))).toBe(true);
});

test("applying cookies mutates mutable responses in-place and clones immutable ones", () => {
  fc.assert(
    fc.property(
      fc.array(VALUE, { minLength: 1, maxLength: 8 }),
      fc.stringMatching(/^[A-Za-z][A-Za-z0-9_-]{0,14}$/),
      fc.integer({ min: 200, max: 599 }),
      (values, name, status) => {
        const normalizedStatus = status === 204 || status === 304 ? 200 : status;
        for (const value of values) {
          const mutable = new Response("ok", {
            status: normalizedStatus,
            headers: { "x-shared": "1" },
          });
          const j = jar().set(name, value);
          const applied = j.apply(mutable);
          expect(applied).toBe(mutable);
          expect(applied.status).toBe(normalizedStatus);
          expect(applied.headers.get("x-shared")).toBe("1");
          const cookies = applied.headers.getSetCookie();
          expect(cookies).toHaveLength(1);
          expect(cookies[0]!.startsWith(`${name}=${encodeURIComponent(value)};`)).toBe(true);

          const immutable = new Response("cached", {
            status: normalizedStatus,
            headers: { "x-shared": "1" },
          });
          Object.defineProperty(immutable.headers, "append", {
            value() {
              throw new TypeError("Headers are immutable");
            },
          });
          const cloned = j.apply(immutable);
          expect(cloned).not.toBe(immutable);
          expect(cloned.status).toBe(normalizedStatus);
          expect(cloned.headers.get("x-shared")).toBe("1");
          expect(cloned.headers.getSetCookie()).toHaveLength(1);
          expect(immutable.headers.getSetCookie()).toHaveLength(0);
        }
      },
    ),
    { numRuns: NUM_RUNS },
  );
});
