import { afterEach, describe, test } from "bun:test";
import { mkdtemp, rm } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { LocalStorageDriver, MemoryStorageDriver } from "../index.ts";
import { verifyStorageDriverContract } from "../src/testing/contracts.ts";

const tempDirs: string[] = [];

afterEach(async () => {
  for (const dir of tempDirs.splice(0)) {
    await rm(dir, { recursive: true, force: true });
  }
});

describe("verifyStorageDriverContract", () => {
  test("MemoryStorageDriver passes default and signed driver contracts", async () => {
    await verifyStorageDriverContract(new MemoryStorageDriver());

    await verifyStorageDriverContract(
      new MemoryStorageDriver({
        presign: (key, opts) => `https://mem.contract.local/${key}?method=${opts?.method ?? "GET"}`,
      }),
      { presign: true, close: true },
    );
  });

  test("LocalStorageDriver passes default and signed driver contracts", async () => {
    const root1 = await mkdtemp(path.join(os.tmpdir(), "sunx-contract-local-1-"));
    tempDirs.push(root1);
    await verifyStorageDriverContract(
      new LocalStorageDriver({ root: root1, cleanupEmptyDirs: true }),
    );

    const root2 = await mkdtemp(path.join(os.tmpdir(), "sunx-contract-local-2-"));
    tempDirs.push(root2);
    await verifyStorageDriverContract(
      new LocalStorageDriver({
        root: root2,
        presign: (key, opts) =>
          `https://local.contract.local/${key}?method=${opts?.method ?? "GET"}`,
      }),
      { presign: true },
    );
  });
});
