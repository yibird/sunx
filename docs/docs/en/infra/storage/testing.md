---
title: Contract Testing
---

# Driver Contract Testing (`@sunxjs/storage/testing`)

`verifyStorageDriverContract()` from `@sunxjs/storage/testing` is completely test-runner agnostic — whether you use `bun test`, Vitest, or a standalone CI script, simply `await verifyStorageDriverContract(driver, options)` to validate that any `StorageDriver` satisfies the full Sunx storage contract. Any failure throws a clear `Error` identifying the exact failing case (`StorageDriver contract failed [<caseName>]: ...`).

---

## The 10 Verified Contract Areas

1. **Missing-object semantics**: `get()` / `stat()` return `undefined`, `exists()` / `delete()` return `false`.
2. **Text writes, metadata & overwrites**: Verifies `key`, `size`, updated metadata, and overwritten contents.
3. **0-byte empty objects**: Verifies `put`, `exists`, `stat`, and `get` round-trips for empty payloads.
4. **Multi-payload round-trips**: Verifies binary `Uint8Array` (including `0x00` and `0xFF`), JSON payloads, and `ReadableStream<Uint8Array>`.
5. **Half-open `Range` edge cases**: Tests middle slices `[4, 10)`, read-to-EOF `[10, EOF)`, empty slices `[5, 5)`, and past-EOF `[100, EOF)`.
6. **Optional native `copy()`**: Verifies copied metadata/body and confirms missing sources throw.
7. **`list()` semantics**: Tests `prefix` filtering, `delimiter: "/"` folder folding (`objects` + `prefixes`), and multi-page `limit` + `cursor` pagination.
8. **Idempotent `delete()` & optional `deleteMany()`**: Second delete returns `false`; batch delete returns exact deleted count.
9. **Optional `presign()`**: Supports forced verification, skipping, or auto-probing (accepting either a non-empty URL or `StorageCapabilityError`).
10. **Optional `close()` & automatic cleanup**: Removes every test object created under the isolated prefix inside `finally`, keeping real buckets clean.

---

## `StorageDriverContractOptions` Reference

| Option | Type | Default | Description |
| --- | --- | --- | --- |
| `prefix` | `string` | Random `sunx-contract/<uuid>` | Isolated key prefix (leading/trailing slashes stripped automatically) so existing data is never touched |
| `presign` | `boolean` | Auto-probe | `true` requires valid `GET` and `PUT` URLs; `false` skips; omitting auto-probes and accepts either a non-empty URL or `StorageCapabilityError` |
| `copy` | `boolean` | `typeof driver.copy === "function"` | Whether to verify native `copy()` |
| `deleteMany` | `boolean` | `typeof driver.deleteMany === "function"` | Whether to verify native `deleteMany()` |
| `close` | `boolean` | `false` | Set to `true` to invoke and verify `driver.close()` at the end of the suite |

---

## Example: Verifying Built-In & Custom Drivers with `bun test`

```ts
// storage-drivers.test.ts — Run with: bun test storage-drivers.test.ts
import { describe, test } from "bun:test";
import { mkdtemp, rm } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { LocalStorageDriver, MemoryStorageDriver } from "@sunxjs/storage";
import { verifyStorageDriverContract } from "@sunxjs/storage/testing";
import { SqliteStorageDriver } from "./sqlite-storage-driver.ts";
import { EncryptedStorageDriver } from "./encrypted-storage-driver.ts";

describe("StorageDriver Contract Suite", () => {
  test("LocalStorageDriver (temporary directory)", async () => {
    const tmpRoot = await mkdtemp(path.join(os.tmpdir(), "sunx-storage-contract-"));
    try {
      const driver = new LocalStorageDriver({ root: tmpRoot, cleanupEmptyDirs: true });
      await verifyStorageDriverContract(driver, {
        copy: true,
        deleteMany: true,
      });
    } finally {
      await rm(tmpRoot, { recursive: true, force: true });
    }
  });

  test("SqliteStorageDriver (native copy, deleteMany, custom presign, close)", async () => {
    const driver = new SqliteStorageDriver({
      filename: ":memory:",
      presign: (key, opts) =>
        `https://files.example.internal/${key}?method=${opts?.method ?? "GET"}&ttl=${opts?.expiresInSeconds ?? 900}`,
    });

    await verifyStorageDriverContract(driver, {
      prefix: "contract/sqlite",
      presign: true,
      copy: true,
      deleteMany: true,
      close: true,
    });
  });

  test("EncryptedStorageDriver wrapping MemoryStorageDriver", async () => {
    const secret = crypto.getRandomValues(new Uint8Array(32));
    const driver = new EncryptedStorageDriver(new MemoryStorageDriver(), secret);

    // Omitting presign enters auto-probe mode: catching StorageCapabilityError passes compliance
    await verifyStorageDriverContract(driver, {
      copy: false,
      deleteMany: true,
      close: true,
    });
  });
});
```

:::tip Running Integration Contract Tests Against S3 / MinIO

In staging or CI integration suites, pass `new S3StorageDriver({ bucket, endpoint, ... })` directly to `verifyStorageDriverContract(driver, { prefix: "ci-contract", presign: true, copy: false, deleteMany: true })`. The suite's `finally` block paginates and deletes every test key created under `ci-contract/` automatically.

:::

---

## Next Steps

- Return to **[Object Storage Overview](/en/infra/storage)** or **[Quick Start & Module Setup](/en/infra/storage/quick-start)**.
- Review the full custom driver and encryption decorator implementations in **[Custom Drivers, Observability & Errors](/en/infra/storage/custom-extensions)**.
