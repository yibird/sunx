import { expect, test } from "bun:test";
import { createApp, decodeMsgpack, encodeMsgpack } from "../src/index.ts";

test("msgpack decodes binary request body and negotiates msgpack response", async () => {
  await using app = await createApp();
  const payload = encodeMsgpack({ hello: "world", n: 42 });
  const res = await app.inject(
    new Request("http://sunx.local/echo", {
      method: "POST",
      headers: {
        "content-type": "application/msgpack",
        accept: "application/msgpack",
      },
      body: payload,
    }),
  );
  expect(res.status).toBe(201);
  expect(res.headers.get("content-type")).toContain("application/msgpack");
  const decoded = decodeMsgpack(new Uint8Array(await res.arrayBuffer()));
  expect(decoded).toEqual({ echoed: { hello: "world", n: 42 } });
});
