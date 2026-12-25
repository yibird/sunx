import { expect, test } from "bun:test";
import type { BunRequest } from "bun";
import * as fc from "fast-check";
import { compileTrustedProxies, resolveClientIp } from "../../src/context/index.ts";
import { CookieJar } from "../../src/cookies/index.ts";
import { parseQueryRecord } from "../../src/validation/index.ts";

function referenceCookies(header: string) {
  const pairs = new Map<string, string>();
  for (const part of header.split(";")) {
    const eq = part.indexOf("=");
    if (eq < 0) continue;
    const key = part.slice(0, eq).trim();
    if (!key || pairs.has(key)) continue;
    let value = part.slice(eq + 1).trim();
    if (value.length > 1 && value.startsWith('"') && value.endsWith('"'))
      value = value.slice(1, -1);
    try {
      pairs.set(key, decodeURIComponent(value));
    } catch {
      pairs.set(key, value);
    }
  }
  return pairs;
}

test("cookie first lookup, subsequent keys and enumeration share one header snapshot", () => {
  const key = fc.constantFrom("sid", "SID", "empty", "bad", "constructor", "__proto__", "");
  const part = fc.oneof(
    fc.constantFrom("missing", "", " x ", "sid=first", "sid=second", "bad=%FF", "empty="),
    fc
      .tuple(key, fc.constantFrom(" ", '"a=b"', "x+y", "%2B", "%%", "%E4%BD%A0", "42=="))
      .map(([k, v]) => " " + k + " = " + v),
  );
  fc.assert(
    fc.property(fc.array(part, { maxLength: 20 }), key, (parts, name) => {
      const header = parts.join(";");
      const request = new Request("http://localhost/", {
        headers: { cookie: header },
      }) as BunRequest;
      const jar = new CookieJar(request);
      const expected = referenceCookies(header);
      expect(jar.has(name)).toBe(expected.has(name));
      request.headers.set("cookie", "sid=changed; new=1");
      expect(jar.get(name)).toBe(expected.get(name));
      expect(jar.get("sid")).toBe(expected.get("sid"));
      expect([...jar.entries()]).toEqual([...expected]);
      expect(jar.has("new")).toBe(false);
    }),
    { numRuns: 200 },
  );
});

test("forwarding preserves nonempty hop counting, trust order and predicate failures", () => {
  const chain = fc.array(
    fc.constantFrom("", "  ", "\t", " public ", "blocked", "trusted", "proxy"),
    { maxLength: 16 },
  );
  fc.assert(
    fc.property(chain, fc.integer({ min: 1, max: 10 }), (fields, hops) => {
      const request = new Request("http://localhost/", {
        headers: { "x-forwarded-for": fields.join(",") },
      });
      const ips = fields.map((v) => v.trim()).filter(Boolean);
      const resolve = (opt: Parameters<typeof compileTrustedProxies>[0]) =>
        resolveClientIp(request, "direct", compileTrustedProxies(opt));
      expect(resolve(true)).toBe(ips[0] ?? "direct");
      expect(resolve(hops)).toBe(ips[Math.max(0, ips.length - hops)] ?? "direct");
      const trusted = ["direct", "proxy", "trusted"];
      const calls: string[] = [];
      const result = resolve((ip, req) => {
        calls.push(ip);
        if (ip === "blocked") throw new Error("predicate failed");
        return req === request && trusted.includes(ip);
      });
      const seen: string[] = ips.length ? ["direct"] : [];
      let expected = "direct";
      for (const ip of ips.reverse()) {
        seen.push(ip);
        expected = ip;
        if (!trusted.includes(ip)) break;
      }
      expect(calls).toEqual(seen);
      expect(result).toBe(expected);
      expect(resolve(trusted)).toBe(expected);
    }),
    { numRuns: 150 },
  );
});

test("query fields follow form decoding, repeated keys, empty flags and malformed UTF-8", () => {
  const token = fc.constantFrom(
    "flag",
    "",
    "=",
    "a=1=2",
    "a=3",
    "a+%2B=b+c",
    "%61=4",
    "%E4%BD%A0=%20",
    "%EF%BB%BF=a",
    "bad=%zz",
    "x=%E2%80",
    "key=%26%3D",
    "__proto__=safe",
    "constructor=value",
  );
  fc.assert(
    fc.property(fc.array(token, { maxLength: 32 }), (entries) => {
      const query = entries.join("&");
      const expected: Record<string, string | string[]> = Object.create(null);
      for (const [key, value] of new URLSearchParams(query)) {
        const prior = expected[key];
        if (prior === undefined) expected[key] = value;
        else if (Array.isArray(prior)) prior.push(value);
        else expected[key] = [prior, value];
      }
      const actual = parseQueryRecord("http://localhost/p?" + query + "#x=ignored");
      expect(Object.getPrototypeOf(actual)).toBeNull();
      expect(actual).toEqual(expected);
    }),
    { numRuns: 250 },
  );
  expect(parseQueryRecord("/p??a=%2B")).toEqual({ a: "+" });
  expect(parseQueryRecord("/p?x=\ud800%20")).toEqual({ x: "� " });
  expect(parseQueryRecord("/p?x=%2B&x=%zz&y=%2&z=%")).toEqual({
    x: ["+", "%zz"],
    y: "%2",
    z: "%",
  });
  expect(parseQueryRecord("/p?x=%E2%80&x=a+b")).toEqual({ x: ["�", "a b"] });
  const flags = "f&".repeat(2048);
  expect(parseQueryRecord("/p?" + flags + "last=1")).toEqual({
    f: Array(2048).fill(""),
    last: "1",
  });
});

test("targeted cookie reads reject partial names, embedded values and invalid lookup keys", () => {
  const header =
    'xsid=x; x=sid=bad; sid2=bad; xx; \t sid \t= "hello%20there"; sid=second; other=ok; k=v';
  const request = new Request("http://localhost/", { headers: { cookie: header } }) as BunRequest;
  const expected = referenceCookies(header);
  for (const name of ["sid", "", "sid ", " sid", "x=sid", "x; x", "id", "x", "xx", "k"]) {
    const jar = new CookieJar(request);
    expect(jar.get(name)).toBe(expected.get(name));
    expect(jar.get("other")).toBe("ok");
    expect(jar.get(name)).toBe(expected.get(name));
    expect(jar.get("k")).toBe("v");
    expect([...jar.entries()]).toEqual([...expected]);
  }
  const snapshot = new CookieJar(request);
  expect(snapshot.get("sid")).toBe("hello there");
  request.headers.set("cookie", "other=changed; k=changed");
  expect(snapshot.get("other")).toBe("ok");
  expect(snapshot.get("k")).toBe("v");
});

test("query escape cursors stop at field and fragment boundaries", () => {
  expect(parseQueryRecord("/%20?+%2B+=x%2By+&a&b&%63=c&+d=%20+&=+%2B#x=%41+")).toEqual({
    " + ": "x+y ",
    a: "",
    b: "",
    c: "c",
    " d": "  ",
    "": " +",
  });
  expect(parseQueryRecord("/?a=&b&c=1=2#%20+")).toEqual({ a: "", b: "", c: "1=2" });
  expect(parseQueryRecord("/?a+b+c=++%2B+x&d=e+f+g&x=%2B")).toEqual({
    "a b c": "  + x",
    d: "e f g",
    x: "+",
  });
  expect(parseQueryRecord("/?%2B&+&+%20&flag&z=%2B+%25%26")).toEqual({
    "+": "",
    " ": "",
    "  ": "",
    flag: "",
    z: "+ %&",
  });
});
