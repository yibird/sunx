import { expect, test } from "bun:test";
import * as fc from "fast-check";
import {
  compileRouteMatcher,
  joinRoutePath,
  lastMatchedParams,
  matchCompiledRoute,
  matchRouteFast,
  normalizePrefix,
} from "../../src/routing/index.ts";

const NUM_RUNS = 40;

function assertNormalized(path: string): void {
  expect(path.startsWith("/")).toBe(true);
  expect(path.includes("//")).toBe(false);
  if (path !== "/") expect(path.endsWith("/")).toBe(false);
}

test("normalizePrefix is total, canonical, and idempotent over a finite exhaustive domain", () => {
  const segments = ["a", "b", ":id", "*", "%2F", ""];
  const variants = new Set<string>(["", "/", "//", "///"]);
  for (const first of segments) {
    for (const second of ["", ...segments]) {
      for (const third of ["", ...segments]) {
        const joined = [first, second, third].filter((part) => part !== "").join("/");
        variants.add(joined);
        variants.add(`/${joined}`);
        variants.add(`${joined}/`);
        variants.add(`/${joined}//`);
        variants.add(`${joined}//`);
      }
    }
  }
  for (const raw of variants) {
    const normalized = normalizePrefix(raw);
    assertNormalized(normalized);
    expect(normalizePrefix(normalized)).toBe(normalized);
    expect(joinRoutePath(raw, "/")).toBe(normalized);
    expect(joinRoutePath(normalized, "")).toBe(normalized);
  }
});

test("normalizePrefix and joinRoutePath stay canonical for arbitrary strings", () => {
  fc.assert(
    fc.property(fc.string({ maxLength: 30 }), (raw) => {
      const normalized = normalizePrefix(raw);
      assertNormalized(normalized);
      expect(normalizePrefix(normalized)).toBe(normalized);
    }),
    { numRuns: NUM_RUNS },
  );
  fc.assert(
    fc.property(fc.string({ maxLength: 20 }), fc.string({ maxLength: 20 }), (prefix, path) => {
      const joined = joinRoutePath(prefix, path);
      assertNormalized(joined);
      expect(joinRoutePath(joined, "/")).toBe(joined);
    }),
    { numRuns: NUM_RUNS },
  );
});

test("matcher precedence is static > param > wildcard regardless of registration order", () => {
  const routes = [
    { info: { method: "GET" as const, path: "/a/b" }, tag: "static" },
    { info: { method: "GET" as const, path: "/a/:id" }, tag: "param" },
    { info: { method: "GET" as const, path: "/a/*" }, tag: "wildcard" },
  ];
  const permutations = [
    [0, 1, 2],
    [0, 2, 1],
    [1, 0, 2],
    [1, 2, 0],
    [2, 0, 1],
    [2, 1, 0],
  ];
  for (const order of permutations) {
    const matcher = compileRouteMatcher(order.map((index) => routes[index]!));
    expect(matchCompiledRoute(matcher, "GET", "/a/b")?.route.tag).toBe("static");
    expect(matchCompiledRoute(matcher, "GET", "/a/x")?.route.tag).toBe("param");
    expect(matchCompiledRoute(matcher, "GET", "/a/x/y")?.route.tag).toBe("wildcard");
    expect(matchCompiledRoute(matcher, "POST", "/a/b")).toBeUndefined();
    expect(matchCompiledRoute(matcher, "GET", "/b")).toBeUndefined();
  }
});

test("short static branches preserve segment boundaries, fallback, and precedence", () => {
  const paths = [
    "/short/a/:id",
    "/short/ab/:id/end",
    "/short/abcd/:id",
    "/short/:key/:id",
    "/mixed/a/:id",
    "/mixed/long-key/:id",
  ];
  const matcher = compileRouteMatcher(
    paths.map((path) => ({ info: { method: "GET" as const, path } })),
  );
  const cases = [
    ["/short/a/42", paths[0], { id: "42" }],
    ["/short/ab/42/end", paths[1], { id: "42" }],
    ["/short/ab/42", paths[3], { key: "ab", id: "42" }],
    ["/short/abcd/42", paths[2], { id: "42" }],
    ["/short/abcde/42", paths[3], { key: "abcde", id: "42" }],
    ["/short/š/42", paths[3], { key: "š", id: "42" }],
    ["/short/%61/42", paths[3], { key: "a", id: "42" }],
    ["/mixed/a/42", paths[4], { id: "42" }],
    ["/mixed/long-key/42", paths[5], { id: "42" }],
  ] as const;
  for (const [path, route, params] of cases) {
    const match = matchCompiledRoute(matcher, "GET", path);
    expect(match?.route.info.path).toBe(route);
    expect(match?.params).toEqual(params);
    expect(matchRouteFast(matcher, "GET", path)).toBe(match?.route);
    expect(lastMatchedParams).toEqual(params);
  }
  expect(matchRouteFast(matcher, "GET", "/short//42")).toBeUndefined();
  expect(lastMatchedParams).toBeUndefined();
});

test("long siblings with a shared prefix match only within the segment", () => {
  const paths = ["/org/organization-001/:id", "/org/organization-002/:id", "/org/:name/:id"];
  const matcher = compileRouteMatcher(
    paths.map((path) => ({ info: { method: "GET" as const, path } })),
  );
  for (const [input, route, params] of [
    ["/org/organization-001/42", paths[0], { id: "42" }],
    ["/org/organization-002/42", paths[1], { id: "42" }],
    ["/org/organization-001x/42", paths[2], { name: "organization-001x", id: "42" }],
    ["/org/organization/42", paths[2], { name: "organization", id: "42" }],
    ["/org/Organization-001/42", paths[2], { name: "Organization-001", id: "42" }],
  ] as const) {
    const matched = matchCompiledRoute(matcher, "GET", input);
    expect(matched?.route.info.path).toBe(route);
    expect(matched?.params).toEqual(params);
  }
});

test("small static tables preserve parameter and wildcard fallbacks", () => {
  const paths = ["/team/engineering/:id", "/team/sales-region/*", "/team/:name/:id"];
  const matcher = compileRouteMatcher(
    paths.map((path) => ({ info: { method: "GET" as const, path } })),
  );
  for (const [input, route, params] of [
    ["/team/engineering/42", paths[0], { id: "42" }],
    ["/team/engineering-extra/42", paths[2], { name: "engineering-extra", id: "42" }],
    ["/team/sales-region/a/b", paths[1], { "*": "a/b" }],
    ["/team/sales-regio/a", paths[2], { name: "sales-regio", id: "a" }],
  ] as const) {
    expect(matchRouteFast(matcher, "GET", input)?.info.path).toBe(route);
    expect(lastMatchedParams).toEqual(params);
  }
});

test("large static tables verify full labels and preserve colliding siblings", () => {
  const labels = ["Aa-service", ...Array.from({ length: 16 }, (_, index) => `region-${index}`)];
  const fallback = "/services/:name/:id";
  const make = (extra: readonly string[]) =>
    compileRouteMatcher(
      [...labels, ...extra]
        .map((label) => `/services/${label}/:id`)
        .concat(fallback)
        .map((path) => ({ info: { method: "GET" as const, path } })),
    );
  const matcher = make([]);
  expect(matchRouteFast(matcher, "GET", "/services/Aa-service/42")?.info.path).toBe(
    "/services/Aa-service/:id",
  );
  expect(matchRouteFast(matcher, "GET", "/services/BB-service/42")?.info.path).toBe(fallback);
  expect(lastMatchedParams).toEqual({ name: "BB-service", id: "42" });
  const withCollision = make(["BB-service"]);
  for (const label of ["Aa-service", "BB-service"]) {
    expect(matchRouteFast(withCollision, "GET", `/services/${label}/42`)?.info.path).toBe(
      `/services/${label}/:id`,
    );
    expect(lastMatchedParams).toEqual({ id: "42" });
  }
});

test("wildcard tail decoding keeps empty segments and trailing slashes", () => {
  const matcher = compileRouteMatcher([{ info: { method: "GET" as const, path: "/tail/*" } }]);
  for (const [input, expected] of [
    ["/tail/%41//%E2%82%AC/%/", "A//€/%/"],
    ["/tail/%E2%82%AC", "€"],
    ["/tail/%ZZ/%2F/", "%ZZ///"],
  ] as const) {
    expect(matchCompiledRoute(matcher, "GET", input)?.params).toEqual({ "*": expected });
  }
});

test("malformed percent escapes preserve the original segment", () => {
  const matcher = compileRouteMatcher([{ info: { method: "GET" as const, path: "/item/:id" } }]);
  for (const [input, expected] of [
    ["%A", "%A"],
    ["%4z", "%4z"],
    ["%41%", "%41%"],
    ["%41%42", "AB"],
    ["%F0%9F%98%80", "😀"],
  ] as const) {
    expect(matchCompiledRoute(matcher, "GET", `/item/${input}`)?.params).toEqual({ id: expected });
  }
});

test("both matcher entry points agree on root, backtracking, terminal params and wildcards", () => {
  const paths = [
    "/*",
    "/files/*",
    "/files/:id",
    "/files/special/detail",
    "/files/:id/info",
    "/health",
  ];
  const matcher = compileRouteMatcher(
    paths.map((path) => ({ info: { method: "GET" as const, path } })),
  );
  for (const [path, template, params] of [
    ["/files/42", "/files/:id", { id: "42" }],
    ["/files/special", "/files/:id", { id: "special" }],
    ["/files/special/info", "/files/:id/info", { id: "special" }],
    ["/files/special/detail", "/files/special/detail", undefined],
    ["/files/", "/files/*", { "*": "" }],
    ["/files/a%2Fb/sub", "/files/*", { "*": "a/b/sub" }],
    ["/", "/*", { "*": "" }],
    ["/health", "/health", undefined],
  ] as const) {
    const normal = matchCompiledRoute(matcher, "GET", path);
    expect(normal?.route.info.path).toBe(template);
    expect(normal?.params).toEqual(params);
    expect(matchRouteFast(matcher, "GET", path)).toBe(normal?.route);
    expect(lastMatchedParams).toEqual(params);
    expect(matchRouteFast(matcher, "POST", path)).toBeUndefined();
    expect(lastMatchedParams).toBeUndefined();
  }
});

test("matched segments decode exactly once, and malformed escapes stay raw", () => {
  const matcher = compileRouteMatcher([
    { info: { method: "GET", path: "/plain/:id" }, tag: "plain" },
  ]);
  fc.assert(
    // `:param` 不匹配空段（/plain/ 不是 /plain/:id），因此生成器至少一个字符。
    fc.property(fc.stringMatching(/^[A-Za-z0-9 ._~-]{1,12}$/), (value) => {
      const encoded = encodeURIComponent(value);
      const matched = matchCompiledRoute(matcher, "GET", `/plain/${encoded}`);
      expect(matched?.params?.id).toBe(value);
    }),
    { numRuns: NUM_RUNS },
  );
  const malformed = matchCompiledRoute(matcher, "GET", "/plain/%ZZ");
  expect(malformed?.params?.id).toBe("%ZZ");
  expect(matchCompiledRoute(matcher, "GET", "/plain/a%2Fb")?.params?.id).toBe("a/b");
});

test("wildcard tails decode once and preserve invalid segments independently", () => {
  const matcher = compileRouteMatcher([{ info: { method: "GET", path: "/files/*" } }]);
  for (const [path, expected] of [
    ["a%20b/c%2Fd/e%252F", "a b/c/d/e%2F"],
    ["a%20b/%zz/%2F%25", "a b/%zz//%"],
    ["%C3/%A9/%C3%A9/%FF", "%C3/%A9/é/%FF"],
    ["%00/%2b/%23/%3F", "\0/+/#/?"],
  ] as const) {
    expect(matchCompiledRoute(matcher, "GET", "/files/" + path)?.params?.["*"]).toBe(expected);
  }
});
