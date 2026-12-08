import { createRpcServer, defineProcedure, defineRpcRouter } from "../index.ts";
import { createTestRpcClient } from "../src/testing/contracts.ts";

const appRouter = defineRpcRouter({
  users: defineRpcRouter({
    hello: defineProcedure
      .input((v) => v as { name: string })
      .query(({ input }) => ({ greeting: `Hello, ${input.name}!` })),
    countdown: defineProcedure
      .input((v) => v as { from: number })
      .stream(async function* ({ input }) {
        for (let n = input.from; n >= 1; n--) {
          yield { tick: n };
        }
      }),
  }),
});

export type AppRouter = typeof appRouter;

const server = createRpcServer({ router: appRouter });
const client = createTestRpcClient<AppRouter>(server);

console.log(await client.users.hello.query({ name: "Sunx" }));
for await (const chunk of client.users.countdown.stream({ from: 3 })) {
  console.log("stream:", chunk);
}
await server.close();
