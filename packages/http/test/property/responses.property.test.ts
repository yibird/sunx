import { expect, test } from "bun:test";
import * as fc from "fast-check";
import { normalizeResult } from "../../src/routing/index.ts";

const NUM_RUNS = 30;
const STATUS = fc.integer({ min: 200, max: 599 });
const NON_BODYLESS_STATUS = STATUS.filter((status) => status !== 204 && status !== 304);

test("empty handler results always produce bodyless 204 unless an explicit status wins", () => {
  fc.assert(
    fc.property(
      fc.constantFrom(null, undefined),
      fc.option(STATUS, { nil: undefined }),
      (value, explicitStatus) => {
        const response = normalizeResult(value, undefined, explicitStatus);
        expect(response.body).toBeNull();
        expect(response.status).toBe(explicitStatus ?? 204);
      },
    ),
    { numRuns: NUM_RUNS },
  );
});

test("204 and 304 strip the body for every non-Response result", () => {
  fc.assert(
    fc.property(
      fc.integer({ min: 204, max: 204 }),
      fc.oneof(fc.string(), fc.jsonValue()),
      (status, value) => {
        const response = normalizeResult(value as never, undefined, status);
        expect(response.status).toBe(status);
        expect(response.body).toBeNull();
      },
    ),
    { numRuns: NUM_RUNS },
  );
  fc.assert(
    fc.property(
      fc.integer({ min: 304, max: 304 }),
      fc.oneof(fc.string(), fc.jsonValue()),
      (status, value) => {
        const response = normalizeResult(value as never, undefined, status);
        expect(response.status).toBe(status);
        expect(response.body).toBeNull();
      },
    ),
    { numRuns: NUM_RUNS },
  );
});

test("strings become text/plain and objects become deterministic JSON", async () => {
  await fc.assert(
    fc.asyncProperty(fc.string(), NON_BODYLESS_STATUS, async (value, status) => {
      const response = normalizeResult(value, undefined, status);
      expect(response.status).toBe(status);
      expect(response.headers.get("content-type")).toContain("text/plain");
      expect(await response.text()).toBe(value);
    }),
    { numRuns: NUM_RUNS },
  );
  await fc.assert(
    fc.asyncProperty(
      fc.dictionary(fc.string({ maxLength: 12 }), fc.jsonValue(), { maxKeys: 6 }),
      NON_BODYLESS_STATUS,
      async (value, status) => {
        const response = normalizeResult(value as never, undefined, status);
        expect(response.status).toBe(status);
        expect(response.headers.get("content-type")).toContain("application/json");
        // JSON 序列化会规范化 -0 / undefined / NaN；与序列化后的期望值比对，
        // 避免把序列化语义本身当成框架缺陷（fast-check 随机种子曾产生 -0 反例）。
        expect(JSON.parse(await response.text())).toEqual(JSON.parse(JSON.stringify(value)));
      },
    ),
    { numRuns: NUM_RUNS },
  );
});

test("explicit Response instances pass through unchanged and POST defaults to 201", async () => {
  const response = new Response("raw", { status: 418, headers: { "x-raw": "1" } });
  expect(normalizeResult(response, undefined, 500)).toBe(response);
  const created = normalizeResult({ id: 1 }, undefined, undefined, 201);
  expect(created.status).toBe(201);
  expect(await created.json()).toEqual({ id: 1 });
});
