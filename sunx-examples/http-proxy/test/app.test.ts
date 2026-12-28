import { expect, test } from "bun:test";
import { createGateway } from "../src/index.ts";

test("proxy streams requests to upstream and strips prefix", async () => {
  const upstream = Bun.serve({
    port: 0,
    hostname: "127.0.0.1",
    fetch(req) {
      return Response.json({ upstreamPath: new URL(req.url).pathname });
    },
  });
  try {
    await using gw = await createGateway(upstream.url.href);
    const res = await gw.inject("/upstream/users/42");
    expect(res.status).toBe(200);
    expect(await res.json()).toEqual({ upstreamPath: "/users/42" });
  } finally {
    upstream.stop(true);
  }
});
