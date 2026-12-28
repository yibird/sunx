import { expect, test } from "bun:test";
import { createMathClient, createRpcApp } from "../src/index.ts";

test("rpc serves typed unary and streaming procedures end-to-end", async () => {
  await using app = await createRpcApp();
  const srv = await app.listen(0);
  const client = createMathClient(`${srv.url}rpc`);

  const sum = await client.add.query({ a: 19, b: 23 });
  expect(sum).toEqual({ sum: 42 });

  const ticks: number[] = [];
  for await (const chunk of client.countdown.stream({ from: 3 })) {
    ticks.push(chunk.n);
  }
  expect(ticks).toEqual([3, 2, 1]);
});
