import { expect, test } from "bun:test";
import { createApp } from "../index.ts";

const key = Symbol.for("sunx:deps");
function metadata(type: Function) {
  Object.defineProperty(type, key, { value: () => ({ version: 1, dependencies: [] }) });
}

test("lazy singleton factories are created on first resolve and reused", async () => {
  let calls = 0;
  const app = createApp({
    providers: [
      {
        provide: "lazy",
        eager: false,
        useFactory: () => {
          calls++;
          return {};
        },
      },
      {
        provide: "eager",
        useFactory: () => {
          calls++;
          return {};
        },
      },
    ],
  });
  await app.init();
  expect(calls).toBe(1);
  const first = await app.resolve("lazy");
  const second = await app.resolve("lazy");
  expect(first).toBe(second);
  expect(calls).toBe(2);
  await app.close();
});

test("lazy classes can skip startup hooks; implementing them is rejected", async () => {
  class Plain {}
  metadata(Plain);
  const app = createApp({ providers: [{ provide: Plain, useClass: Plain, eager: false }] });
  await app.init();
  expect(await app.resolve(Plain)).toBeInstanceOf(Plain);
  await app.close();

  class Hooked {
    onModuleInit() {}
  }
  metadata(Hooked);
  const rejected = createApp({ providers: [{ provide: Hooked, useClass: Hooked, eager: false }] });
  await expect(rejected.init()).rejects.toMatchObject({
    name: "ProviderRegistrationError",
    message: expect.stringMatching(/lazy.*onModuleInit/i),
  });
  await rejected.close();
});

test("resolved lazy singletons join destroy/dispose; unresolved ones are untouched", async () => {
  const events: string[] = [];
  const app = createApp({
    providers: [
      {
        provide: "used",
        eager: false,
        useFactory: () => ({
          onModuleDestroy() {
            events.push("destroy:used");
          },
          dispose() {
            events.push("dispose:used");
          },
        }),
      },
      {
        provide: "unused",
        eager: false,
        useFactory: () => ({
          onModuleDestroy() {
            events.push("destroy:unused");
          },
          dispose() {
            events.push("dispose:unused");
          },
        }),
      },
    ],
  });
  await app.init();
  await app.resolve("used");
  await app.close();
  expect(events).toEqual(["destroy:used", "dispose:used"]);
});
