import { expect, test } from "bun:test";
import { createToken, defineModule, ProviderCreationError } from "../index.ts";
import { Injector } from "../src/container/injector/index.ts";
import { ModuleCompiler } from "../src/module/compiler.ts";

test("singleton creation is deduplicated and retried after a rejection", async () => {
  const RESOURCE = createToken<object>("resource");
  const gate = Promise.withResolvers<void>();
  let attempts = 0;
  const injector = new Injector(
    new ModuleCompiler().compile(
      defineModule({
        providers: [
          {
            provide: RESOURCE,
            useFactory: async () => {
              attempts++;
              await gate.promise;
              if (attempts === 1) throw new Error("retry");
              return {};
            },
          },
        ],
      }),
    ),
  );
  const first = Promise.allSettled([injector.resolve(RESOURCE), injector.resolve(RESOURCE)]);
  gate.resolve();
  const failed = await first;
  expect(failed.map((result) => result.status)).toEqual(["rejected", "rejected"]);
  expect(attempts).toBe(1);

  const [a, b] = await Promise.all([injector.resolve(RESOURCE), injector.resolve(RESOURCE)]);
  expect(a).toBe(b);
  expect(attempts).toBe(2);
  await injector.destroy();
});

test("concurrent consumer failures keep their own dependency paths", async () => {
  const gate = Promise.withResolvers<void>();
  const injector = new Injector(
    new ModuleCompiler().compile(
      defineModule({
        name: "Root",
        providers: [
          {
            provide: "shared",
            useFactory: async () => {
              await gate.promise;
              throw new Error("offline");
            },
          },
          { provide: "left", inject: ["shared"], useFactory: (value: unknown) => value },
          { provide: "right", inject: ["shared"], useFactory: (value: unknown) => value },
        ],
      }),
    ),
  );
  const left = injector.resolve("left");
  const right = injector.resolve("right");
  gate.resolve();
  const results = await Promise.allSettled([left, right]);
  expect(results[0]?.status).toBe("rejected");
  expect(results[1]?.status).toBe("rejected");
  if (results[0]?.status === "rejected" && results[1]?.status === "rejected") {
    expect(results[0].reason).toBeInstanceOf(ProviderCreationError);
    expect(results[0].reason.providerPath).toEqual(["Root.left", "Root.shared"]);
    expect(results[1].reason.providerPath).toEqual(["Root.right", "Root.shared"]);
  }
  await injector.destroy();
});
