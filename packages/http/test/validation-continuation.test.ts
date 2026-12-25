import { expect, test } from "bun:test";
import { HttpValidationError } from "../src/errors/index.ts";
import type { HttpContext } from "../src/types.ts";
import { compileRouteValidator } from "../src/validation/route-validator.ts";
import { createSchemaAdapter } from "../src/validation/schema.ts";

function fixture(): HttpContext {
  const request = new Request("http://localhost/x?q=1", {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: '{"ok":true}',
  });
  return {
    request,
    params: {},
    query: new URL(request.url).searchParams,
    headers: request.headers,
  } as HttpContext;
}

test("sync and suspended validation collect the same issues without consuming later sources twice", async () => {
  for (const pause of [undefined, "params", "query", "headers", "body"]) {
    const calls: string[] = [];
    const schema = createSchemaAdapter((_, { source }) => {
      calls.push(source);
      const result = source === "query" ? { value: undefined } : { issues: [{ message: source }] };
      return source === pause ? Promise.resolve(result) : result;
    });
    const validate = compileRouteValidator({
      params: schema,
      query: schema,
      headers: schema,
      body: schema,
    });
    const error = await Promise.resolve()
      .then(() => validate(fixture()))
      .catch((cause: unknown) => cause);
    expect(error).toBeInstanceOf(HttpValidationError);
    expect((error as HttpValidationError).issues.map((i) => i.source)).toEqual([
      "params",
      "headers",
      "body",
    ]);
    expect(calls).toEqual(["params", "query", "headers", "body"]);
  }
  const empty = createSchemaAdapter(() => ({ value: undefined }));
  const sync = compileRouteValidator({ params: empty, query: empty, headers: empty })(fixture());
  expect(sync).not.toBeInstanceOf(Promise);
  expect(Object.keys(sync)).toEqual(["params", "query", "headers"]);
});

test("async validation preserves issue order before and after suspension", async () => {
  const fail = createSchemaAdapter((_, { source }) => ({ issues: [{ message: source }] }));
  const later = createSchemaAdapter(async (_, { source }) => ({ issues: [{ message: source }] }));
  const validate = compileRouteValidator({
    params: fail,
    query: later,
    headers: fail,
    body: later,
  });
  let error: unknown;
  try {
    await validate(fixture());
  } catch (cause) {
    error = cause;
  }
  expect(error).toBeInstanceOf(HttpValidationError);
  expect((error as HttpValidationError).issues.map((issue) => issue.source)).toEqual([
    "params",
    "query",
    "headers",
    "body",
  ]);
});

test("async validators retain explicit undefined values on successful results", async () => {
  const empty = createSchemaAdapter(async () => ({ value: undefined }));
  const validate = compileRouteValidator({ params: empty, headers: empty, body: empty });
  expect(Object.keys(await validate(fixture()))).toEqual(["params", "headers", "body"]);
});
