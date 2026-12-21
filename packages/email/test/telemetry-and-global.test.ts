import { expect, test } from "bun:test";
import { createMailer, EmailConfigurationError, EmailModule, Mailer } from "../index.ts";

const KIND = Symbol.for("sunx:telemetry:kind");
const ATTACH = Symbol.for("sunx:telemetry:attach");
const SOURCE = Symbol.for("sunx:telemetry:source");

test("EmailModule defaults global=false, forwards global=true, and validates non-boolean global", () => {
  expect(EmailModule.forRoot().global).toBe(false);
  expect(EmailModule.forRoot({ global: true }).global).toBe(true);
  expect(() => EmailModule.forRoot({ global: "yes" as never })).toThrow(EmailConfigurationError);
  expect(EmailModule.forRootAsync({ useFactory: () => ({}) }).global).toBe(false);
  expect(EmailModule.forRootAsync({ global: true, useFactory: () => ({}) }).global).toBe(true);
  expect(() => EmailModule.forRootAsync({ global: 1 as never, useFactory: () => ({}) })).toThrow(
    EmailConfigurationError,
  );
});

test("Mailer exposes telemetry kind and deduplicates dynamically attached observers", async () => {
  expect(Object.getOwnPropertyDescriptor(Mailer.prototype, KIND)?.value).toBe("email");
  expect(Object.getOwnPropertyDescriptor(Mailer.prototype, KIND)?.enumerable).toBe(false);

  const mailer = createMailer();
  let calls = 0;
  const src = { id: "t1" };
  const obs1 = { onOperation: () => void calls++ };
  Object.defineProperty(obs1, SOURCE, { value: src, enumerable: false });
  const obs2 = { onOperation: () => void calls++ };
  Object.defineProperty(obs2, SOURCE, { value: src, enumerable: false });

  const attach = (mailer as unknown as Record<PropertyKey, (o: unknown) => void>)[ATTACH]!;
  attach.call(mailer, obs1);
  attach.call(mailer, obs2);
  expect(() => attach.call(mailer, {})).toThrow(EmailConfigurationError);

  await mailer.send({ from: "a@b.com", to: "c@d.com", subject: "s", text: "body" });
  expect(calls).toBe(1);
  await mailer.close();
});
