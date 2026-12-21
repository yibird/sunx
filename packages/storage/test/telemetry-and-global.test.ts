import { expect, test } from "bun:test";
import {
  createStorageManager,
  Storage,
  StorageConfigurationError,
  StorageManager,
  StorageModule,
} from "../index.ts";

const KIND = Symbol.for("sunx:telemetry:kind");
const ATTACH = Symbol.for("sunx:telemetry:attach");
const SOURCE = Symbol.for("sunx:telemetry:source");

test("StorageModule defaults global=false, forwards global=true, and validates non-boolean global", () => {
  expect(StorageModule.forRoot().global).toBe(false);
  expect(StorageModule.forRoot({ global: true }).global).toBe(true);
  expect(() => StorageModule.forRoot({ global: "yes" as never })).toThrow(
    StorageConfigurationError,
  );
  expect(StorageModule.forRootAsync({ useFactory: () => ({}) }).global).toBe(false);
  expect(StorageModule.forRootAsync({ global: true, useFactory: () => ({}) }).global).toBe(true);
  expect(() => StorageModule.forRootAsync({ global: 1 as never, useFactory: () => ({}) })).toThrow(
    StorageConfigurationError,
  );
});

test("Storage and StorageManager expose telemetry kind and deduplicate attached observers across disks and scopes", async () => {
  expect(Object.getOwnPropertyDescriptor(Storage.prototype, KIND)?.value).toBe("storage");
  expect(Object.getOwnPropertyDescriptor(StorageManager.prototype, KIND)?.value).toBe("storage");
  expect(Object.getOwnPropertyDescriptor(Storage.prototype, KIND)?.enumerable).toBe(false);

  const manager = createStorageManager({ default: "a", disks: { a: {}, b: {} } });
  const scopedA = manager.disk("a").scope("sub");
  let calls = 0;
  const src = { id: "t1" };
  const obs1 = { onOperation: () => void calls++ };
  Object.defineProperty(obs1, SOURCE, { value: src, enumerable: false });
  const obs2 = { onOperation: () => void calls++ };
  Object.defineProperty(obs2, SOURCE, { value: src, enumerable: false });

  const attachMgr = (manager as unknown as Record<PropertyKey, (o: unknown) => void>)[ATTACH]!;
  const attachDisk = (manager.disk("a") as unknown as Record<PropertyKey, (o: unknown) => void>)[
    ATTACH
  ]!;
  attachMgr.call(manager, obs1);
  attachDisk.call(manager.disk("a"), obs2);
  expect(() => attachMgr.call(manager, {})).toThrow(StorageConfigurationError);

  await scopedA.exists("missing.txt");
  await manager.disk("b").exists("missing.txt");
  expect(calls).toBe(2);
  await manager.close();
});
