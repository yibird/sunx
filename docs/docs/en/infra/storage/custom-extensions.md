---
title: Custom Drivers & Extensions
---

# Custom Drivers & Extensions

`@sunx/storage` stays easy to extend because its `StorageDriver` contract is intentionally minimal: a driver only persists, reads, deletes, and lists physical keys, while the `Storage` facade takes care of key validation, namespace sandboxing, streaming size caps, copy/batch-delete fallbacks, error wrapping, and telemetry.

This chapter walks through **4 complete runnable demos**: building a driver from scratch, decorating any existing driver with transparent AES-GCM encryption, writing custom observers and key utilities, and validating drivers with the official contract test suite.

---

## Facade vs. Driver Responsibilities

Before writing a driver, check what the `Storage` facade already handles for you:

| Concern | Handled by `Storage` Facade | Implemented by `StorageDriver` |
|---|---|---|
| Closed-state checks (`StorageClosedError`) | Enforced automatically | Only implement idempotent `close?()` if holding resources |
| Key & prefix validation | Calls `normalizeStorageKey` / `normalizeStoragePrefix` | Optionally call the same helpers if the driver is also used standalone |
| Namespace `prefix` & `scope()` | Translates logical ↔ physical keys and strips prefixes on return | Operates purely on physical keys |
| `maxObjectSize` guard | Known-size precheck + chunk-counting stream wrapper + copy check | Not needed (except driver-wide quotas) |
| Metadata immutability | Freezes returned `StorageObjectMetadata` & `customMetadata` | Return `StorageObjectMetadata` |
| Error wrapping & logging | Wraps non-`StorageError` throws into `StorageDriverError` and logs | Return `undefined`/`false` on misses; throw raw I/O errors |
| Telemetry (`StorageObserver`) | Records timing, bytes, outcome (`success`/`miss`/`error`), isolates errors | No instrumentation boilerplate |
| Batch `deleteMany` | Deduplicates keys & falls back to bounded concurrency (`16`) `delete()` | **Optional**: implement when backend supports native batch/transactional delete |
| `copy` & `move` | Falls back to streaming `get` → `put` for `copy`; orchestrates `move` safely | **Optional**: implement `copy?()` for server-side zero-copy |
| `presign` | Validates `method` & `expiresInSeconds`; throws `StorageCapabilityError` if absent | **Optional**: implement only if backend supports presigned URLs |
| Core I/O (6 required methods) | Delegates to driver | **Required**: `name`, `put`, `get`, `stat`, `exists`, `delete`, `list` |

---

## Example 1: Implementing a Custom Driver (`SqliteStorageDriver`)

For single-node or edge apps that want small assets and config blobs stored inside the same SQLite database (single-file backups, transactional deletes), you can build a zero-dependency `SqliteStorageDriver` directly on Bun's built-in `bun:sqlite`.

Below is a **complete, runnable** driver implementing `Range` reads, `delimiter` folder folding, cursor pagination, transactional `deleteMany()`, native `copy()`, optional `presign()` (throwing `StorageCapabilityError` when omitted), and idempotent `close()`:

```ts
// sqlite-storage-driver.ts
import { Database } from "bun:sqlite";
import {
  inferContentType,
  normalizeStorageKey,
  normalizeStoragePrefix,
  StorageCapabilityError,
  StorageNotFoundError,
  type StorageCopyOptions,
  type StorageData,
  type StorageDriver,
  type StorageGetOptions,
  type StorageListOptions,
  type StorageListResult,
  type StorageObjectMetadata,
  type StoragePresignOptions,
  type StoragePutOptions,
  type StorageReadResult,
} from "@sunx/storage";

export interface SqliteStorageDriverOptions {
  /** SQLite file path; defaults to `":memory:"` */
  readonly filename?: string;
  /** Stable driver identifier; defaults to `"sqlite"` */
  readonly name?: string;
  /** Optional presigned URL callback; throws `StorageCapabilityError` when omitted */
  readonly presign?: (key: string, options?: StoragePresignOptions) => string | Promise<string>;
}

interface ObjectRow {
  key: string;
  body: Uint8Array;
  size: number;
  content_type: string | null;
  etag: string;
  last_modified: number;
  custom_metadata: string | null;
}

interface MetaRow {
  key: string;
  size: number;
  content_type: string | null;
  etag: string;
  last_modified: number;
  custom_metadata: string | null;
}

const TEXT_ENCODER = new TextEncoder();

async function readStorageData(data: StorageData): Promise<Uint8Array> {
  if (typeof data === "string") return TEXT_ENCODER.encode(data);
  if (data instanceof Uint8Array) return data.slice();
  if (data instanceof ArrayBuffer) return new Uint8Array(data.slice(0));
  if (ArrayBuffer.isView(data)) {
    return new Uint8Array(data.buffer, data.byteOffset, data.byteLength).slice();
  }
  if (data instanceof Blob) return new Uint8Array(await data.arrayBuffer());

  // ReadableStream<Uint8Array>
  const reader = data.getReader();
  const chunks: Uint8Array[] = [];
  let total = 0;
  try {
    while (true) {
      const { done, value } = await reader.read();
      if (done) break;
      if (value.byteLength > 0) {
        chunks.push(value);
        total += value.byteLength;
      }
    }
  } finally {
    reader.releaseLock();
  }
  const merged = new Uint8Array(total);
  let offset = 0;
  for (const chunk of chunks) {
    merged.set(chunk, offset);
    offset += chunk.byteLength;
  }
  return merged;
}

function bytesToStream(bytes: Uint8Array): ReadableStream<Uint8Array> {
  const copy = bytes.byteLength === 0 ? undefined : bytes.slice();
  return new ReadableStream<Uint8Array>({
    start(controller) {
      if (copy) controller.enqueue(copy);
      controller.close();
    },
  });
}

function sha256Etag(bytes: Uint8Array): string {
  const hasher = new Bun.CryptoHasher("sha256");
  hasher.update(bytes);
  return `"${hasher.digest("hex")}"`;
}

function rowToMetadata(row: MetaRow): StorageObjectMetadata {
  const customMetadata = row.custom_metadata
    ? (JSON.parse(row.custom_metadata) as Record<string, string>)
    : undefined;
  return Object.freeze({
    key: row.key,
    size: row.size,
    ...(row.content_type ? { contentType: row.content_type } : {}),
    etag: row.etag,
    lastModified: new Date(row.last_modified),
    ...(customMetadata ? { customMetadata: Object.freeze(customMetadata) } : {}),
  });
}

export class SqliteStorageDriver implements StorageDriver {
  readonly name: string;
  readonly #db: Database;
  readonly #presign?: (key: string, options?: StoragePresignOptions) => string | Promise<string>;
  #closed = false;

  constructor(options: SqliteStorageDriverOptions = {}) {
    this.name = options.name?.trim() || "sqlite";
    this.#presign = options.presign;
    this.#db = new Database(options.filename ?? ":memory:", { create: true });
    this.#db.run("PRAGMA journal_mode = WAL;");
    this.#db.run(`
      CREATE TABLE IF NOT EXISTS storage_objects (
        key TEXT PRIMARY KEY,
        body BLOB NOT NULL,
        size INTEGER NOT NULL,
        content_type TEXT,
        etag TEXT NOT NULL,
        last_modified INTEGER NOT NULL,
        custom_metadata TEXT
      );
    `);
  }

  async put(
    key: string,
    data: StorageData,
    options?: StoragePutOptions,
  ): Promise<StorageObjectMetadata> {
    const normalizedKey = normalizeStorageKey(key);
    const bytes = await readStorageData(data);
    const contentType = options?.contentType ?? inferContentType(normalizedKey) ?? null;
    const etag = sha256Etag(bytes);
    const lastModified = Date.now();
    const customMetadataJson = options?.customMetadata
      ? JSON.stringify(options.customMetadata)
      : null;

    this.#db
      .query(
        `INSERT OR REPLACE INTO storage_objects
         (key, body, size, content_type, etag, last_modified, custom_metadata)
         VALUES (?1, ?2, ?3, ?4, ?5, ?6, ?7)`,
      )
      .run(normalizedKey, bytes, bytes.byteLength, contentType, etag, lastModified, customMetadataJson);

    return rowToMetadata({
      key: normalizedKey,
      size: bytes.byteLength,
      content_type: contentType,
      etag,
      last_modified: lastModified,
      custom_metadata: customMetadataJson,
    });
  }

  async get(key: string, options?: StorageGetOptions): Promise<StorageReadResult | undefined> {
    const normalizedKey = normalizeStorageKey(key);
    const row = this.#db
      .query<ObjectRow, [string]>("SELECT * FROM storage_objects WHERE key = ?1")
      .get(normalizedKey);
    if (!row) return undefined;

    const fullBytes = row.body instanceof Uint8Array ? row.body : new Uint8Array(row.body);
    const slice = options?.range
      ? fullBytes.subarray(options.range.start, options.range.end)
      : fullBytes;

    return Object.freeze({
      body: bytesToStream(slice),
      metadata: rowToMetadata(row),
    });
  }

  async stat(key: string): Promise<StorageObjectMetadata | undefined> {
    const normalizedKey = normalizeStorageKey(key);
    const row = this.#db
      .query<MetaRow, [string]>(
        "SELECT key, size, content_type, etag, last_modified, custom_metadata FROM storage_objects WHERE key = ?1",
      )
      .get(normalizedKey);
    return row ? rowToMetadata(row) : undefined;
  }

  async exists(key: string): Promise<boolean> {
    const normalizedKey = normalizeStorageKey(key);
    const row = this.#db
      .query<{ found: number }, [string]>("SELECT 1 AS found FROM storage_objects WHERE key = ?1")
      .get(normalizedKey);
    return row !== null;
  }

  async delete(key: string): Promise<boolean> {
    const normalizedKey = normalizeStorageKey(key);
    const result = this.#db.query("DELETE FROM storage_objects WHERE key = ?1").run(normalizedKey);
    return result.changes > 0;
  }

  /** Native transactional batch delete returning the exact number of deleted objects */
  async deleteMany(keys: readonly string[]): Promise<number> {
    if (keys.length === 0) return 0;
    const uniqueKeys = Array.from(new Set(keys.map((k) => normalizeStorageKey(k))));
    const stmt = this.#db.query("DELETE FROM storage_objects WHERE key = ?1");
    const runBatch = this.#db.transaction((batch: string[]) => {
      let deleted = 0;
      for (const k of batch) {
        if (stmt.run(k).changes > 0) deleted++;
      }
      return deleted;
    });
    return runBatch(uniqueKeys);
  }

  /** Native in-database copy without streaming bytes back through the application */
  async copy(
    sourceKey: string,
    destinationKey: string,
    options?: StorageCopyOptions,
  ): Promise<StorageObjectMetadata> {
    const src = normalizeStorageKey(sourceKey);
    const dst = normalizeStorageKey(destinationKey);
    const source = this.#db
      .query<ObjectRow, [string]>("SELECT * FROM storage_objects WHERE key = ?1")
      .get(src);
    if (!source) throw new StorageNotFoundError(src);

    const contentType = options?.contentType ?? source.content_type ?? inferContentType(dst) ?? null;
    const customMetadataJson = options?.customMetadata
      ? JSON.stringify(options.customMetadata)
      : source.custom_metadata;
    const lastModified = Date.now();

    this.#db
      .query(
        `INSERT OR REPLACE INTO storage_objects
         (key, body, size, content_type, etag, last_modified, custom_metadata)
         VALUES (?1, ?2, ?3, ?4, ?5, ?6, ?7)`,
      )
      .run(dst, source.body, source.size, contentType, source.etag, lastModified, customMetadataJson);

    return rowToMetadata({
      key: dst,
      size: source.size,
      content_type: contentType,
      etag: source.etag,
      last_modified: lastModified,
      custom_metadata: customMetadataJson,
    });
  }

  /** Listing with prefix filter, delimiter folding, and base64url cursor pagination */
  async list(options?: StorageListOptions): Promise<StorageListResult> {
    const prefix = normalizeStoragePrefix(options?.prefix, { preserveTrailingSlash: true });
    const delimiter = options?.delimiter ?? "";
    const limit = options?.limit ?? 1000;
    const after = options?.cursor
      ? Buffer.from(options.cursor, "base64url").toString("utf8")
      : undefined;

    const rows = this.#db
      .query<MetaRow, []>(
        "SELECT key, size, content_type, etag, last_modified, custom_metadata FROM storage_objects ORDER BY key COLLATE BINARY",
      )
      .all();

    type Entry =
      | { kind: "object"; sortKey: string; meta: StorageObjectMetadata }
      | { kind: "prefix"; sortKey: string };

    const entries: Entry[] = [];
    const seenPrefixes = new Set<string>();

    for (const row of rows) {
      if (prefix && !row.key.startsWith(prefix)) continue;
      if (delimiter) {
        const rest = row.key.slice(prefix.length);
        const idx = rest.indexOf(delimiter);
        if (idx !== -1) {
          const commonPrefix = prefix + rest.slice(0, idx + delimiter.length);
          if (!seenPrefixes.has(commonPrefix)) {
            seenPrefixes.add(commonPrefix);
            entries.push({ kind: "prefix", sortKey: commonPrefix });
          }
          continue;
        }
      }
      entries.push({ kind: "object", sortKey: row.key, meta: rowToMetadata(row) });
    }

    entries.sort((a, b) => (a.sortKey < b.sortKey ? -1 : a.sortKey > b.sortKey ? 1 : 0));

    const remaining = after === undefined ? entries : entries.filter((e) => e.sortKey > after);
    const truncated = remaining.length > limit;
    const page = truncated ? remaining.slice(0, limit) : remaining;
    const nextCursor = truncated && page.length > 0
      ? Buffer.from(page[page.length - 1]!.sortKey, "utf8").toString("base64url")
      : undefined;

    return Object.freeze({
      objects: Object.freeze(page.filter((e) => e.kind === "object").map((e) => e.meta)),
      prefixes: Object.freeze(page.filter((e) => e.kind === "prefix").map((e) => e.sortKey)),
      ...(nextCursor ? { cursor: nextCursor } : {}),
      truncated,
    });
  }

  /** Honestly throws StorageCapabilityError (SXT7005) when no presign callback is configured */
  presign(key: string, options?: StoragePresignOptions): string | Promise<string> {
    const normalizedKey = normalizeStorageKey(key);
    if (!this.#presign) {
      throw new StorageCapabilityError("presign", this.name);
    }
    return this.#presign(normalizedKey, options);
  }

  /** Idempotent close */
  close(): void {
    if (this.#closed) return;
    this.#closed = true;
    this.#db.close();
  }
}
```

---

## Example 2: Decorator Pattern — Transparent AES-GCM Encryption (`EncryptedStorageDriver`)

Because `StorageDriver` is tiny and orthogonal, you can wrap **any** driver (`MemoryStorageDriver`, `LocalStorageDriver`, `S3StorageDriver`, or `SqliteStorageDriver`) in a decorator to layer on client-side encryption, compression, tenant quotas, or auditing without modifying the underlying driver.

`EncryptedStorageDriver` below uses standard Web Crypto `AES-256-GCM`:

- Generates a fresh 12-byte random IV per write, using the envelope `[4B magic "SXE1"][12B IV][ciphertext + 16B GCM auth tag]` (32-byte fixed overhead).
- Binds the normalized physical `key` as GCM `additionalData` (AAD), preventing ciphertext-swapping attacks across keys.
- Intentionally omits `copy()` so the `Storage` facade falls back to `get → put`, re-encrypting under the destination key with a fresh IV and new AAD; intentionally throws `StorageCapabilityError` on `presign()` so raw ciphertext is never exposed via direct URLs.

```ts
// encrypted-storage-driver.ts
import {
  normalizeStorageKey,
  StorageCapabilityError,
  type StorageData,
  type StorageDriver,
  type StorageGetOptions,
  type StorageListOptions,
  type StorageListResult,
  type StorageObjectMetadata,
  type StoragePutOptions,
  type StorageReadResult,
} from "@sunx/storage";

const MAGIC = new Uint8Array([0x53, 0x58, 0x45, 0x31]); // "SXE1"
const IV_LENGTH = 12;
const GCM_TAG_LENGTH = 16;
const ENVELOPE_OVERHEAD = MAGIC.byteLength + IV_LENGTH + GCM_TAG_LENGTH; // 32 bytes
const TEXT_ENCODER = new TextEncoder();

async function toBytes(data: StorageData): Promise<Uint8Array> {
  if (typeof data === "string") return TEXT_ENCODER.encode(data);
  if (data instanceof Uint8Array) return data.slice();
  if (data instanceof ArrayBuffer) return new Uint8Array(data.slice(0));
  if (ArrayBuffer.isView(data)) {
    return new Uint8Array(data.buffer, data.byteOffset, data.byteLength).slice();
  }
  if (data instanceof Blob) return new Uint8Array(await data.arrayBuffer());

  const reader = data.getReader();
  const chunks: Uint8Array[] = [];
  let total = 0;
  try {
    while (true) {
      const { done, value } = await reader.read();
      if (done) break;
      if (value.byteLength > 0) {
        chunks.push(value);
        total += value.byteLength;
      }
    }
  } finally {
    reader.releaseLock();
  }
  const merged = new Uint8Array(total);
  let offset = 0;
  for (const chunk of chunks) {
    merged.set(chunk, offset);
    offset += chunk.byteLength;
  }
  return merged;
}

function bytesToStream(bytes: Uint8Array): ReadableStream<Uint8Array> {
  const copy = bytes.byteLength === 0 ? undefined : bytes.slice();
  return new ReadableStream<Uint8Array>({
    start(controller) {
      if (copy) controller.enqueue(copy);
      controller.close();
    },
  });
}

export class EncryptedStorageDriver implements StorageDriver {
  readonly name: string;
  readonly #inner: StorageDriver;
  readonly #keyPromise: Promise<CryptoKey>;

  /**
   * @param inner Any underlying StorageDriver to wrap
   * @param rawSecret32Bytes 32-byte (256-bit) AES-GCM master key
   */
  constructor(inner: StorageDriver, rawSecret32Bytes: Uint8Array) {
    if (rawSecret32Bytes.byteLength !== 32) {
      throw new RangeError("AES-256-GCM key must be exactly 32 bytes.");
    }
    this.#inner = inner;
    this.name = `encrypted(${inner.name})`;
    const keyCopy = rawSecret32Bytes.slice();
    this.#keyPromise = crypto.subtle.importKey("raw", keyCopy, { name: "AES-GCM" }, false, [
      "encrypt",
      "decrypt",
    ]);
  }

  async put(
    key: string,
    data: StorageData,
    options?: StoragePutOptions,
  ): Promise<StorageObjectMetadata> {
    const normalizedKey = normalizeStorageKey(key);
    const plaintext = await toBytes(data);
    const cryptoKey = await this.#keyPromise;
    const iv = crypto.getRandomValues(new Uint8Array(IV_LENGTH));

    const ciphertext = new Uint8Array(
      await crypto.subtle.encrypt(
        { name: "AES-GCM", iv, additionalData: TEXT_ENCODER.encode(normalizedKey) },
        cryptoKey,
        plaintext,
      ),
    );

    const envelope = new Uint8Array(MAGIC.byteLength + IV_LENGTH + ciphertext.byteLength);
    envelope.set(MAGIC, 0);
    envelope.set(iv, MAGIC.byteLength);
    envelope.set(ciphertext, MAGIC.byteLength + IV_LENGTH);

    const rawMeta = await this.#inner.put(normalizedKey, envelope, options);
    return this.#toPlaintextMetadata(rawMeta, plaintext.byteLength);
  }

  async get(key: string, options?: StorageGetOptions): Promise<StorageReadResult | undefined> {
    const normalizedKey = normalizeStorageKey(key);
    const raw = await this.#inner.get(normalizedKey);
    if (!raw) return undefined;

    const envelope = await toBytes(raw.body);
    if (
      envelope.byteLength < ENVELOPE_OVERHEAD ||
      envelope[0] !== MAGIC[0] ||
      envelope[1] !== MAGIC[1] ||
      envelope[2] !== MAGIC[2] ||
      envelope[3] !== MAGIC[3]
    ) {
      throw new Error(`Storage object "${normalizedKey}" is not a valid SXE1 encrypted envelope.`);
    }

    const iv = envelope.subarray(MAGIC.byteLength, MAGIC.byteLength + IV_LENGTH);
    const ciphertext = envelope.subarray(MAGIC.byteLength + IV_LENGTH);
    const cryptoKey = await this.#keyPromise;

    const plaintext = new Uint8Array(
      await crypto.subtle.decrypt(
        { name: "AES-GCM", iv, additionalData: TEXT_ENCODER.encode(normalizedKey) },
        cryptoKey,
        ciphertext,
      ),
    );

    const slice = options?.range
      ? plaintext.subarray(options.range.start, options.range.end)
      : plaintext;

    return Object.freeze({
      body: bytesToStream(slice),
      metadata: this.#toPlaintextMetadata(raw.metadata, plaintext.byteLength),
    });
  }

  async stat(key: string): Promise<StorageObjectMetadata | undefined> {
    const raw = await this.#inner.stat(key);
    return raw ? this.#toPlaintextMetadata(raw) : undefined;
  }

  exists(key: string): Promise<boolean> {
    return this.#inner.exists(key);
  }

  delete(key: string): Promise<boolean> {
    return this.#inner.delete(key);
  }

  deleteMany(keys: readonly string[]): Promise<number> {
    if (typeof this.#inner.deleteMany === "function") {
      return this.#inner.deleteMany(keys);
    }
    return Promise.all(keys.map((k) => this.#inner.delete(k))).then(
      (results) => results.filter(Boolean).length,
    );
  }

  async list(options?: StorageListOptions): Promise<StorageListResult> {
    const raw = await this.#inner.list(options);
    return Object.freeze({
      objects: Object.freeze(raw.objects.map((meta) => this.#toPlaintextMetadata(meta))),
      prefixes: raw.prefixes,
      ...(raw.cursor === undefined ? {} : { cursor: raw.cursor }),
      truncated: raw.truncated,
    });
  }

  /** Encrypted objects cannot be served raw via presigned URLs */
  presign(): never {
    throw new StorageCapabilityError("presign", this.name);
  }

  close(): Promise<void> | void {
    return this.#inner.close?.();
  }

  #toPlaintextMetadata(raw: StorageObjectMetadata, knownPlainSize?: number): StorageObjectMetadata {
    const size = knownPlainSize ?? Math.max(0, raw.size - ENVELOPE_OVERHEAD);
    return Object.freeze({
      ...raw,
      size,
    });
  }
}
```

Drop it right into `createStorage()` or `StorageModule.forRoot()`:

```ts
import { createStorage, S3StorageDriver } from "@sunx/storage";
import { EncryptedStorageDriver } from "./encrypted-storage-driver.ts";

const secretKey = Buffer.from(process.env.STORAGE_ENCRYPTION_KEY_HEX!, "hex"); // 32 bytes
const encryptedS3 = new EncryptedStorageDriver(
  new S3StorageDriver({ bucket: "sensitive-contracts" }),
  secretKey,
);

const vault = createStorage({ driver: encryptedS3, ownsDriver: true });
await vault.put("contracts/c-001.pdf", pdfBytes); // Stored as AES-256-GCM ciphertext in S3
```

---

## Example 3: Custom `StorageObserver` & Key / MIME Utilities

### Custom Side-Channel Observer (`StorageObserver`)

After every public operation, `Storage` emits a frozen `StorageObservation` to `observer` / `observers`:

- Fields: `operation`, `driver`, `outcome` (`"success" | "miss" | "error"`), `durationMs`, `bytes?`, and `error?`.
- **Deliberately omits the raw business key** to avoid high-cardinality metric explosions and PII leakage.
- Both synchronous throws and async rejections inside observers are isolated by `Storage` and never break business calls.

```ts
import {
  createStorage,
  MemoryStorageDriver,
  type StorageObservation,
  type StorageObserver,
} from "@sunx/storage";

class LatencyAndThroughputObserver implements StorageObserver {
  readonly stats = new Map<string, { count: number; misses: number; errors: number; bytes: number; totalMs: number }>();

  onOperation(obs: StorageObservation): void {
    const key = `${obs.driver}:${obs.operation}`;
    const entry = this.stats.get(key) ?? { count: 0, misses: 0, errors: 0, bytes: 0, totalMs: 0 };
    entry.count++;
    entry.totalMs += obs.durationMs;
    if (obs.bytes !== undefined) entry.bytes += obs.bytes;
    if (obs.outcome === "miss") entry.misses++;
    if (obs.outcome === "error") entry.errors++;
    this.stats.set(key, entry);
  }
}

const metricsObserver = new LatencyAndThroughputObserver();
const storage = createStorage({
  driver: new MemoryStorageDriver(),
  // Can be combined alongside storageTelemetry(telemetry, { disk: "uploads" }) from @sunx/observability
  observers: [metricsObserver],
  ownsDriver: true,
});

await storage.put("reports/q1.json", JSON.stringify({ revenue: 128000 }));
await storage.get("reports/q1.json");
await storage.get("reports/missing.json"); // outcome === "miss"

console.log(Object.fromEntries(metricsObserver.stats));
await storage.close();
```

### Exported Key Normalization & MIME Helpers

When writing custom drivers, CDN signers, or access guards, reuse the five pure helper functions exported from `@sunx/storage` so your key rules match the facade identically:

```ts
import {
  inferContentType,
  joinStorageKey,
  normalizeStorageKey,
  normalizeStoragePrefix,
  stripStoragePrefix,
} from "@sunx/storage";

// 1. Normalize a single object key (strips one leading "/" by default; blocks "..", "\\", control chars)
const key = normalizeStorageKey("/avatars/u-42.webp"); // "avatars/u-42.webp"

// 2. Normalize a namespace prefix (set preserveTrailingSlash: true for list() directory boundaries)
const ns = normalizeStoragePrefix("/tenants/acme/"); // "tenants/acme"
const listPrefix = normalizeStoragePrefix("logs/2026/", { preserveTrailingSlash: true }); // "logs/2026/"

// 3. Safely join prefix + logical key (enforcing combined UTF-8 byte length <= maxKeyLength)
const physicalKey = joinStorageKey(ns, key); // "tenants/acme/avatars/u-42.webp"

// 4. Strip namespace prefix back to logical key (returns undefined if outside namespace)
const logicalKey = stripStoragePrefix(physicalKey, ns); // "avatars/u-42.webp"
const outside = stripStoragePrefix("tenants/other/avatars/u-42.webp", ns); // undefined

// 5. Infer MIME type from file extension (37 built-in text/image/audio/video/font/archive extensions)
console.log(inferContentType("docs/readme.md")); // "text/markdown; charset=utf-8"
console.log(inferContentType("assets/logo.svg")); // "image/svg+xml"
console.log(inferContentType("archive/raw")); // undefined
```

---

## Example 4: Official Driver Contract Test Suite (`@sunx/storage/testing`)

`verifyStorageDriverContract()` from `@sunx/storage/testing` is test-runner agnostic and verifies **10 core contract areas** for any `StorageDriver`:

1. Missing-object semantics (`get` / `stat` return `undefined`, `exists` / `delete` return `false`)
2. Text write, metadata, and overwrite behavior
3. 0-byte empty object write/read/stat
4. Binary `Uint8Array`, JSON, and `ReadableStream<Uint8Array>` round-trips
5. `Range` edge cases (middle slice, read-to-EOF, empty `start === end`, past-EOF `start >= size`)
6. Optional native `copy()` (including throwing on missing source)
7. `list()` prefix filtering, `delimiter: "/"` folder folding, and multi-page cursor pagination
8. Idempotent `delete()` and optional native `deleteMany()` deleted count
9. Optional `presign()` (auto-probing accepts either a non-empty URL or `StorageCapabilityError`)
10. Optional `close()`, plus automatic cleanup of all created test keys in `finally`

```ts
// storage-drivers.test.ts — Run with: bun test storage-drivers.test.ts
import { describe, test } from "bun:test";
import { MemoryStorageDriver } from "@sunx/storage";
import { verifyStorageDriverContract } from "@sunx/storage/testing";
import { SqliteStorageDriver } from "./sqlite-storage-driver.ts";
import { EncryptedStorageDriver } from "./encrypted-storage-driver.ts";

describe("Custom StorageDriver Contract Compliance", () => {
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

    // Omitting presign auto-probes: catching StorageCapabilityError (SXT7005) passes compliance
    await verifyStorageDriverContract(driver, {
      copy: false,
      deleteMany: true,
      close: true,
    });
  });
});
```

:::tip Contract Suite Options (`StorageDriverContractOptions`)

- `prefix?`: isolated key prefix for the run (defaults to a random `sunx-contract/<uuid>` so real buckets stay clean).
- `presign?`: `true` requires a non-empty URL; `false` skips; omitting auto-probes and accepts `StorageCapabilityError`.
- `copy?` / `deleteMany?`: enabled automatically when the driver implements the corresponding method.
- `close?`: defaults to `false`; set to `true` to verify `driver.close()` at the end of the suite.

:::

---

## Navigation

- Back to **[Architecture & Quick Start](./)** for the three-layer architecture and multi-disk wiring.
- Back to **[Streaming, Security & Multi-Disk](./production-guide)** for HTTP 206 Range streaming, S3 presigned URLs, and the error code reference.
