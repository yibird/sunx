import type { BunRequest } from "bun";
import { expect, test } from "bun:test";
import { RequestContext } from "../src/context/index.ts";
import { decodeBody } from "../src/validation/input-parsers.ts";

test("a consumed stream uses buffered bytes and preserves an explicit undefined parsed body", async () => {
  const request = new Request("http://localhost/", {
    method: "POST",
    headers: { "content-type": "application/problem+json" },
    body: '{"id":123}',
  }) as BunRequest;
  const ctx = new RequestContext(request, { path: "/", method: "POST" } as never);
  ctx.setRawBody(new Uint8Array(await request.arrayBuffer()));
  expect(request.bodyUsed).toBe(true);
  for (const preserve of [false, true]) {
    expect(await decodeBody(request, preserve, undefined, ctx)).toEqual({ id: 123 });
  }
  ctx.setParsedBody(undefined);
  expect(await decodeBody(request, true, undefined, ctx)).toBeUndefined();
});
