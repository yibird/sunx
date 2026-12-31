import { defineModule } from "@sunxjs/core";
import { HttpFactory, HttpModule } from "@sunxjs/http";
import { createRpcClient, defineProcedure, defineRpcRouter, RpcModule } from "@sunxjs/rpc";
import { z } from "zod";

export const mathRouter = defineRpcRouter({
  add: defineProcedure
    .input(z.object({ a: z.number(), b: z.number() }))
    .query(({ input }) => ({ sum: input.a + input.b })),
  countdown: defineProcedure
    .input(z.object({ from: z.number().int().min(1) }))
    .stream(async function* ({ input }) {
      for (let i = input.from; i >= 1; i--) {
        yield { n: i };
      }
    }),
});

export function createRpcApp() {
  return HttpFactory.create(
    defineModule({
      name: "RpcDemo",
      imports: [
        HttpModule.forRoot({ logRoutes: false, banner: false, session: false }),
        RpcModule.forRoot({ router: mathRouter, prefix: "/rpc" }),
      ],
    }),
    { logger: false },
  );
}

export function createMathClient(baseUrl: string, fetcher?: typeof fetch) {
  return createRpcClient<typeof mathRouter>({ baseUrl, fetch: fetcher });
}

if (import.meta.main) {
  await using app = await createRpcApp();
  const srv = await app.listen(3003);
  const client = createMathClient(`${srv.url}rpc`);
  console.log("add:", await client.add.query({ a: 2, b: 3 }));
}
