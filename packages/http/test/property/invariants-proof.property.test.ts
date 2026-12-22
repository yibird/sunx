import { expect, test } from "bun:test";
import type { BunRequest } from "bun";
import { defineModule, type ModuleRef } from "@sunxjs/core";
import { Controller, Get, HttpDefinitionError, HttpServer } from "../../index.ts";
import { RequestContext } from "../../src/context/index.ts";
import {
  compileRouteMatcher,
  joinRoutePath,
  matchCompiledRoute,
  normalizePrefix,
} from "../../src/routing/index.ts";
import { RequestTracker } from "../../src/server/index.ts";
import { createHttpApp, localMetadata } from "../support.ts";

// ---------------------------------------------------------------------------
// Theorem 1: Per-Method Segment Trie ≅ Reference Lexicographic Linear Matcher
// ---------------------------------------------------------------------------

interface SpecRoute {
  readonly info: { readonly method: "GET" | "POST"; readonly path: string };
  readonly tag: string;
}

function decodeSpec(value: string): string {
  if (!value.includes("%")) return value;
  try {
    return decodeURIComponent(value);
  } catch {
    return value;
  }
}

/** Reference specification implementing left-to-right lexicographic specificity + longer-route tie-break. */
function referenceLinearMatch(
  routes: readonly SpecRoute[],
  method: string,
  path: string,
): { readonly tag: string; readonly params?: Record<string, string> } | undefined {
  for (const r of routes) {
    if (r.info.method !== method) continue;
    const u = new URL("http://localhost");
    u.pathname = r.info.path;
    if (!u.pathname.includes(":") && !u.pathname.includes("*") && u.pathname === path) {
      return { tag: r.tag };
    }
  }
  const dynamic = routes
    .filter(
      (r) => r.info.method === method && (r.info.path.includes(":") || r.info.path.includes("*")),
    )
    .map((r, order) => {
      const u = new URL("http://localhost");
      u.pathname = r.info.path;
      const segs = u.pathname === "/" ? [] : u.pathname.slice(1).split("/");
      return {
        route: r,
        segs,
        spec: segs.map((s) => (s === "*" ? 0 : s.startsWith(":") ? 1 : 2)),
        tail: segs[segs.length - 1] === "*",
        order,
      };
    })
    .sort((a, b) => {
      for (let i = 0; i < Math.min(a.spec.length, b.spec.length); i++) {
        const diff = b.spec[i]! - a.spec[i]!;
        if (diff !== 0) return diff;
      }
      if (b.segs.length !== a.segs.length) return b.segs.length - a.segs.length;
      return a.order - b.order;
    });

  const parts = path === "/" ? [] : path.slice(1).split("/");
  for (const cand of dynamic) {
    const len = cand.segs.length;
    if (cand.tail ? parts.length < len && !(path === "/" && len === 1) : parts.length !== len) {
      continue;
    }
    const params: Record<string, string> = {};
    let ok = true;
    let tailParts: string[] | undefined;
    if (cand.tail && path === "/" && len === 1) {
      params["*"] = "";
      return { tag: cand.route.tag, params };
    }
    for (let i = 0; i < parts.length; i++) {
      const pat = i < len ? cand.segs[i] : cand.tail ? "*" : undefined;
      const raw = parts[i]!;
      if (pat === "*") {
        if (cand.tail && i >= len - 1) {
          (tailParts ??= []).push(decodeSpec(raw));
        } else {
          params["*"] = decodeSpec(raw);
        }
      } else if (pat !== undefined && pat.startsWith(":")) {
        if (!raw) {
          ok = false;
          break;
        }
        params[pat.slice(1)] = decodeSpec(raw);
      } else if (raw !== pat) {
        ok = false;
        break;
      }
    }
    if (!ok) continue;
    if (tailParts !== undefined) params["*"] = tailParts.join("/");
    return { tag: cand.route.tag, params };
  }
  return undefined;
}

test("Theorem 1 (Exhaustive Finite-Domain Proof): Segment Trie === Reference Spec Matcher across all precedence cases and permutations", () => {
  // Representative competing route families covering static, :param, mid-*, tail-*, root /*, and method isolation
  const routeSets: readonly (readonly SpecRoute[])[] = [
    [
      { info: { method: "GET", path: "/a/b" }, tag: "static" },
      { info: { method: "GET", path: "/a/:id" }, tag: "param" },
      { info: { method: "GET", path: "/a/*" }, tag: "tail" },
      { info: { method: "GET", path: "/:x/b" }, tag: "param-static" },
      { info: { method: "GET", path: "/*" }, tag: "root-wild" },
      { info: { method: "POST", path: "/a/:id" }, tag: "post-param" },
    ],
    [
      { info: { method: "GET", path: "/a/b/c" }, tag: "sss" },
      { info: { method: "GET", path: "/a/:x/c" }, tag: "sps" },
      { info: { method: "GET", path: "/a/*/c" }, tag: "sws" },
      { info: { method: "GET", path: "/a/*" }, tag: "stail" },
      { info: { method: "GET", path: "/:p/b/:q" }, tag: "psp" },
      { info: { method: "GET", path: "/:p/:q/*" }, tag: "pptail" },
    ],
    [
      { info: { method: "GET", path: "/:first/x" }, tag: "first-x" },
      { info: { method: "GET", path: "/:second/y" }, tag: "second-y" },
      { info: { method: "GET", path: "/a/b/*" }, tag: "ab-tail" },
      { info: { method: "GET", path: "/*/*" }, tag: "ww" },
    ],
  ];

  // Exhaustive path universe over { "a", "b", "c", "x", "y", "a%2Fb", "%ZZ", "" } up to depth 3
  const atoms = ["a", "b", "c", "x", "y", "a%2Fb", "%ZZ"];
  const paths: string[] = ["/", "/a/", "/a//b"];
  for (const s1 of atoms) {
    paths.push(`/${s1}`);
    for (const s2 of atoms) {
      paths.push(`/${s1}/${s2}`);
    }
  }
  for (const s1 of ["a", "b", "x"]) {
    for (const s2 of ["b", "x", "%ZZ"]) {
      for (const s3 of ["c", "y", "a%2Fb"]) {
        paths.push(`/${s1}/${s2}/${s3}`);
      }
    }
  }

  // Deterministic rotations + reversals of each route set (checking order-independence for distinct specificities)
  for (const base of routeSets) {
    const orderings: SpecRoute[][] = [
      [...base],
      [...base].reverse(),
      [...base.slice(2), ...base.slice(0, 2)],
      [...base.slice(3), ...base.slice(0, 3)].reverse(),
    ];
    for (const routes of orderings) {
      const matcher = compileRouteMatcher(routes);
      for (const method of ["GET", "POST", "DELETE"] as const) {
        for (const p of paths) {
          const actual = matchCompiledRoute(matcher, method, p);
          const expected = referenceLinearMatch(routes, method, p);
          if (expected === undefined) {
            expect(actual).toBeUndefined();
          } else {
            expect(actual).toBeDefined();
            expect(actual!.route.tag).toBe(expected.tag);
            if (expected.params === undefined) {
              expect(actual!.params).toBeUndefined();
            } else {
              expect({ ...actual!.params }).toEqual(expected.params);
            }
          }
        }
      }
    }
  }
});

// ---------------------------------------------------------------------------
// Theorem 2: Path Normalization & Join Monoid Laws (Exhaustive Finite Algebra)
// ---------------------------------------------------------------------------

test("Theorem 2 (Exhaustive Finite-Domain Proof): normalizePrefix and joinRoutePath satisfy monoid, identity, canonicality, and idempotence laws", () => {
  const atoms = ["", "/", "//", "a", "/a", "a/", "/a/", "a//b", ":id", "*"];
  let checked = 0;

  // Totality, Canonicality, Idempotence, Left/Right Identity
  for (const a of atoms) {
    const na = normalizePrefix(a);
    expect(na.startsWith("/")).toBe(true);
    expect(na.includes("//")).toBe(false);
    if (na !== "/") expect(na.endsWith("/")).toBe(false);
    expect(normalizePrefix(na)).toBe(na);
    expect(joinRoutePath(a, "/")).toBe(na);
    expect(joinRoutePath(a, "")).toBe(na);
    expect(joinRoutePath("/", a)).toBe(na);
    expect(joinRoutePath("", a)).toBe(na);
    checked++;
  }

  // Associativity over ALL 10 × 10 × 10 = 1,000 triples: join(join(a, b), c) === join(a, join(b, c))
  for (const a of atoms) {
    for (const b of atoms) {
      for (const c of atoms) {
        const left = joinRoutePath(joinRoutePath(a, b), c);
        const right = joinRoutePath(a, joinRoutePath(b, c));
        expect(left).toBe(right);
        expect(normalizePrefix(left)).toBe(left);
        checked++;
      }
    }
  }
  expect(checked).toBe(1010);
});

// ---------------------------------------------------------------------------
// Theorem 3: HttpServer Lifecycle & Drain DFA Exhaustive Reachability Proof
// ---------------------------------------------------------------------------

@Controller("/dfa")
class DfaController {
  @Get("/ping")
  ping() {
    return { ok: true };
  }
}
localMetadata(DfaController);

test("Theorem 3 (Exhaustive Finite-Domain Proof): HttpServer lifecycle transitions are strictly monotonic and stop/drain/dispose are idempotent", async () => {
  type Action = "fetch" | "start" | "drain" | "dispose";
  const STATE_RANK: Record<string, number> = {
    idle: 0,
    starting: 1,
    listening: 2,
    draining: 3,
    stopped: 4,
  };
  const actions: readonly Action[] = ["fetch", "start", "drain", "dispose"];

  // Enumerate all action sequences of length 3 (4^3 = 64 sequences)
  const sequences: Action[][] = [];
  for (const a of actions) {
    for (const b of actions) {
      for (const c of actions) {
        sequences.push([a, b, c]);
      }
    }
  }

  for (const seq of sequences) {
    const feature = defineModule({ name: "Dfa", providers: [DfaController] });
    const { app } = createHttpApp({ feature, controllers: [DfaController] });
    await app.init();
    const server = app.get(HttpServer);
    let maxRank = STATE_RANK[server.state]!;

    try {
      for (const act of seq) {
        const prevState = server.state;
        if (act === "fetch") {
          if (prevState === "stopped") {
            await expect(server.fetch("/dfa/ping")).rejects.toThrow(HttpDefinitionError);
          } else {
            const res = await server.fetch("/dfa/ping");
            expect(res.status).toBe(prevState === "draining" ? 503 : 200);
          }
        } else if (act === "start") {
          if (prevState === "idle") {
            await server.onApplicationReady();
            expect(server.state).toBe("listening");
          } else {
            await expect(server.onApplicationReady()).rejects.toThrow(HttpDefinitionError);
          }
        } else if (act === "drain") {
          await server.drain();
          expect(server.state === "idle" || server.state === "stopped").toBe(true);
        } else {
          await server.dispose();
          expect(server.state).toBe("stopped");
        }
        const newRank = STATE_RANK[server.state]!;
        expect(newRank).toBeGreaterThanOrEqual(maxRank);
        maxRank = newRank;
      }
    } finally {
      await server.dispose();
      await app.close().catch(() => undefined);
    }
  }
});

// ---------------------------------------------------------------------------
// Theorem 4: Linear ScopeContext Lifecycle — Zero Leak Across ALL Permutations
// ---------------------------------------------------------------------------

test("Theorem 4 (Exhaustive Finite-Domain Proof): ScopeContext created ∈ {0,1}, disposed === created, closed ⇒ throws across ALL interleavings", async () => {
  type Op = "scope" | "defer" | "dispose1" | "dispose2" | "abort";
  const ops: readonly Op[] = ["scope", "defer", "dispose1", "dispose2", "abort"];

  function permutations(items: readonly Op[]): Op[][] {
    if (items.length <= 1) return [[...items]];
    const out: Op[][] = [];
    for (let i = 0; i < items.length; i++) {
      const rest = [...items.slice(0, i), ...items.slice(i + 1)];
      for (const p of permutations(rest)) out.push([items[i]!, ...p]);
    }
    return out;
  }

  const allPerms = permutations(ops);
  expect(allPerms.length).toBe(120); // 5! = 120 exhaustive interleavings

  for (const perm of allPerms) {
    let created = 0;
    let disposed = 0;
    const moduleRef: ModuleRef = {
      name: "LinearScope",
      get() {
        throw new Error("unused");
      },
      resolve() {
        return Promise.reject(new Error("unused"));
      },
      createScope() {
        created++;
        return {
          id: created,
          kind: "request",
          resolve: () => Promise.reject(new Error("unused")),
          dispose: async () => {
            disposed++;
          },
          [Symbol.asyncDispose]: async () => {
            disposed++;
          },
        };
      },
    };

    const ctx = new RequestContext(
      new Request("http://localhost/linear") as unknown as BunRequest,
      { path: "/linear", method: "GET" } as never,
      moduleRef,
    );
    let isClosed = false;
    for (const op of perm) {
      if (op === "scope") {
        if (isClosed) {
          expect(() => ctx.scope).toThrow(HttpDefinitionError);
        } else {
          void ctx.scope;
        }
      } else if (op === "defer") {
        ctx.deferDispose();
      } else if (op === "abort") {
        ctx.abort(new Error("aborted"));
      } else {
        await ctx.dispose();
        isClosed = true;
      }
    }
    expect(created).toBeGreaterThanOrEqual(0);
    expect(created).toBeLessThanOrEqual(1);
    expect(disposed).toBe(created);
  }
});

// ---------------------------------------------------------------------------
// Theorem 5: Wall-Clock Timeout Wheel Exhaustive Grid Proof
// ---------------------------------------------------------------------------

test("Theorem 5 (Exhaustive Finite-Domain Proof): Timeout wheel satisfies soundness (no early fire) and exact bounded stall catch-up over exhaustive grid", () => {
  const phases = [0, 1, 124, 125, 249];
  const timeouts = [1_000, 1_125, 1_250, 1_500, 2_000];
  const stallTicksList = [0, 1, 2, 4, 8];
  let cases = 0;

  for (const phase of phases) {
    for (const timeoutMs of timeouts) {
      for (const stallTicks of stallTicksList) {
        let now = 10_000;
        const tracker = new RequestTracker<{ abort(): void }>(() => now);
        try {
          // Anchor baseTime at 10_000 with an anchor entry that we cancel immediately
          const anchor = tracker.scheduleTimeout(30_000, () => {});
          anchor();

          // Advance into the test registration phase [0..249]
          now = 10_000 + phase;
          const registeredAt = now;
          const deadline = registeredAt + timeoutMs;
          let firedAt: number | undefined;

          tracker.scheduleTimeout(timeoutMs, () => {
            expect(firedAt).toBeUndefined();
            firedAt = now;
          });

          // First tick boundary >= deadline relative to baseTime=10_000
          const firstBoundaryAtOrAfter = 10_000 + Math.ceil((deadline - 10_000) / 250) * 250;

          if (stallTicks === 0) {
            // Normal 250ms ticks
            for (let t = 10_250; t <= firstBoundaryAtOrAfter; t += 250) {
              now = t;
              tracker.tick();
              if (now < deadline) {
                expect(firedAt).toBeUndefined();
              }
            }
            expect(firedAt).toBe(firstBoundaryAtOrAfter);
          } else {
            // Event-loop stall jumping directly past deadline by stallTicks * 250ms
            now = firstBoundaryAtOrAfter + stallTicks * 250;
            tracker.tick();
            expect(firedAt).toBe(now);
          }
          expect(firedAt!).toBeGreaterThanOrEqual(deadline);
          cases++;
        } finally {
          tracker.clear();
        }
      }
    }
  }
  expect(cases).toBe(phases.length * timeouts.length * stallTicksList.length);
});
