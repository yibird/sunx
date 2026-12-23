---
title: Custom Drivers, Observability & Errors
---

# Custom Drivers, Observability & Errors

`@sunxjs/storage` stays easy to extend because its `StorageDriver` contract is intentionally minimal: drivers only store, read, delete, and list physical keys, while the `Storage` facade centrally handles key validation, prefix sandboxing, streaming size limits, metadata freezing, error wrapping, and observability.

This chapter covers four extension pillars:
1. Facade vs. `StorageDriver` responsibility boundaries
2. Writing a custom driver (`SqliteStorageDriver`) and a transparent encryption decorator (`EncryptedStorageDriver`)
3. Side-channel observability (`StorageObserver` & `StorageObservation`)
4. Complete 8-class `StorageError` hierarchy and HTTP error mapping

---

## 1. Facade vs. `StorageDriver` Responsibilities

| Concern | Handled by `Storage` Facade | Implemented by `StorageDriver` |
| --- | --- | --- |
| Closed-state checks (`StorageClosedError`) | Enforced automatically | Implement idempotent `close?()` only if holding handles/connections |
| Key & prefix validation | Calls `normalizeStorageKey` / `normalizeStoragePrefix` | Optionally reuse the same helpers if the driver may be called directly |
| `prefix` & `scope()` sandboxing | Translates logical ↔ physical keys and strips prefixes on return | Operates purely on physical keys |
| `maxObjectSize` guard | Known-size precheck + chunk-counting stream wrapper + copy check | Not needed (except driver-wide quotas) |
| Metadata immutability (`Object.freeze`) | Freezes returned metadata and `customMetadata` | Return `StorageObjectMetadata` |
| Error wrapping & structured logging | Wraps non-`StorageError` throws into `StorageDriverError` and logs | Return `undefined` / `false` on misses; throw raw I/O errors |
| Telemetry (`StorageObserver`) | Records timing, bytes, outcome (`success`/`miss`/`error`), isolates errors | Zero instrumentation boilerplate |
| Batch `deleteMany` | Deduplicates keys & falls back to bounded concurrency (`16`) `delete()` | **Optional**: implement when backend supports native batch/transactional delete |
| `copy` & `move` | Falls back to streaming `get → put` for `copy`; orchestrates `move` safely | **Optional**: implement `copy?()` for server-side zero-copy |
| `presign` | Validates `method` & `expiresInSeconds`; throws `StorageCapabilityError` if absent | **Optional**: implement only when backend supports presigned URLs |
| Core interface (`name` + 6 methods) | Delegates to driver | **Required**: `name`, `put`, `get`, `stat`, `exists`, `delete`, `list` |

---

## 2. Example 1: Writing `SqliteStorageDriver` from Scratch

Single-node or edge apps often benefit from storing small assets and snapshots inside the same SQLite database for single-file backups and transactional deletes. Below is a complete, runnable `SqliteStorageDriver` built on Bun's built-in `bun:sqlite` supporting `Range` slicing, `delimiter` folding, cursor pagination, transactional `deleteMany()`, native `copy()`, and optional `presign()`:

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
} from "@sunxjs/storage";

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

  /** Native transactional batch delete returning the exact deleted count */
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

    const contentType =
      options?.contentType ?? source.content_type ?? inferContentType(dst) ?? null;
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
    const nextCursor =
      truncated && page.length > 0
        ? Buffer.from(page[page.length - 1]!.sortKey, "utf8").toString("base64url")
        : undefined;

    return Object.freeze({
      objects: Object.freeze(page.filter((e) => e.kind === "object").map((e) => e.meta)),
      prefixes: Object.freeze(page.filter((e) => e.kind === "prefix").map((e) => e.sortKey)),
      ...(nextCursor ? { cursor: nextCursor } : {}),
      truncated,
    });
  }

  /** Honestly throws StorageCapabilityError when no presign callback is configured */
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

## 3. Example 2: Decorator Pattern — Transparent AES-256-GCM Encryption

Wrap **any** `StorageDriver` (`MemoryStorageDriver`, `LocalStorageDriver`, `S3StorageDriver`, or `SqliteStorageDriver`) with a decorator to layer on client-side encryption, compression, or auditing without touching the underlying driver.

`EncryptedStorageDriver` uses Web Crypto `AES-256-GCM`:

- Generates a fresh 12-byte random IV per write using the envelope `[4B magic "SXE1"][12B IV][ciphertext + 16B GCM tag]` (32-byte fixed overhead).
- Binds the normalized physical `key` as GCM `additionalData` (AAD), preventing ciphertext swapping across keys.
- Intentionally omits `copy()` so the `Storage` facade re-encrypts via `get → put` with a new IV and destination AAD, and throws `StorageCapabilityError` on `presign()` so raw ciphertext is never exposed over direct URLs.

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
} from "@sunxjs/storage";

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
    return Object.freeze({ ...raw, size });
  }
}
```

Use it identically to any built-in driver:

```ts
import { createStorage, S3StorageDriver } from "@sunxjs/storage";
import { EncryptedStorageDriver } from "./encrypted-storage-driver.ts";

const secretKey = Buffer.from(process.env.STORAGE_ENCRYPTION_KEY_HEX!, "hex"); // 32 bytes
const encryptedS3 = new EncryptedStorageDriver(
  new S3StorageDriver({ bucket: "sensitive-contracts" }),
  secretKey,
);

const vault = createStorage({ driver: encryptedS3, ownsDriver: true });
await vault.put("contracts/c-001.pdf", pdfBytes); // Persisted to S3 as AES-256-GCM ciphertext
```

---

## 4. Observability (`StorageObserver` & `StorageObservation`)

After every public operation, `Storage` emits a frozen `StorageObservation` to configured `observer` / `observers`.

### `StorageObservation` Fields

| Field | Type | Description |
| --- | --- | --- |
| `operation` | `StorageOperation` | `"put" \| "get" \| "stat" \| "exists" \| "delete" \| "deleteMany" \| "copy" \| "move" \| "list" \| "presign" \| "close"` |
| `driver` | `string` | Underlying driver name (`driver.name`) |
| `outcome` | `StorageOperationOutcome` | `"success"`, `"miss"` (not found or 0 deleted), or `"error"` |
| `duration` | `number` | Operation elapsed duration in milliseconds |
| `bytes` | `number \| undefined` | Byte count transferred or inspected (e.g. `put`, `get`, `stat`, `copy`, `move`) |
| `error` | `unknown` | Thrown error when `outcome === "error"` |

:::info Privacy & Fault Isolation

- `StorageObservation` **deliberately omits raw object keys**, preventing high-cardinality label explosions and PII leaks in metrics/traces.
- Both synchronous throws and async rejections inside observers are strictly isolated so telemetry bugs never fail storage operations or block sibling observers.
- Observers configured at the top level of `StorageManagerOptions` are inherited automatically by disks that do not override them; `scope()` views share their root's observer list.

:::

### Custom `StorageObserver` Example

```ts
import {
  createStorage,
  MemoryStorageDriver,
  type StorageObservation,
  type StorageObserver,
} from "@sunxjs/storage";

interface OpStats {
  count: number;
  misses: number;
  errors: number;
  bytes: number;
  totalDuration: number; // Cumulative duration in milliseconds
}

class LatencyAndThroughputObserver implements StorageObserver {
  readonly stats = new Map<string, OpStats>();

  onOperation(obs: StorageObservation): void {
    const key = `${obs.driver}:${obs.operation}`;
    const entry = this.stats.get(key) ?? {
      count: 0,
      misses: 0,
      errors: 0,
      bytes: 0,
      totalDuration: 0,
    };
    entry.count++;
    entry.totalDuration += obs.duration;
    if (obs.bytes !== undefined) entry.bytes += obs.bytes;
    if (obs.outcome === "miss") entry.misses++;
    if (obs.outcome === "error") entry.errors++;
    this.stats.set(key, entry);
  }
}

const metricsObserver = new LatencyAndThroughputObserver();
await using storage = createStorage({
  driver: new MemoryStorageDriver(),
  // Can be combined alongside storageTelemetry(...) from @sunxjs/observability
  observers: [metricsObserver],
  ownsDriver: true,
});

await storage.putJson("reports/q1.json", { revenue: 128000 });
await storage.get("reports/q1.json");
await storage.get("reports/missing.json"); // outcome === "miss"

console.log(Object.fromEntries(metricsObserver.stats));
```

---

## 5. Complete Error Hierarchy (All 8 `StorageError` Classes)

All public errors extend `StorageError`. Branch using `instanceof` and typed properties — **never parse `error.message`**:

```text
StorageError (base class, cause?)
├── StorageConfigurationError  (invalid options, disk name, Range, list/presign args, or driver)
├── StorageKeyError            (invalid/overlong key or prefix, or local symlink escape)
├── StorageNotFoundError       (extra field: key)
├── StorageDriverError         (extra fields: operation, driver, cause?)
├── StorageCapabilityError     (extra fields: capability, driver)
├── StorageSizeLimitError      (extra fields: maxBytes, actualBytes?)
└── StorageClosedError         (operating on a closed Storage, scoped view, or StorageManager)
```

| Error Class | Extra Readonly Fields | Typical Trigger | Recommended Handling |
| --- | --- | --- | --- |
| `StorageError` | `cause?` | Base storage error; also thrown on `putJson()` serialization failure or `getJson()` invalid JSON (`cause: SyntaxError`) | Fallback `500` or alert on corrupt payload |
| `StorageConfigurationError` | `cause?` | Invalid config, disk name, `StorageRange`, `list` args, `presign` method, driver shape, or `putJson(key, undefined)` | Fail fast at startup or fix caller input |
| `StorageKeyError` | `cause?` | Empty key/prefix, control chars / `\` / `..` / drive prefix / UNC / `//`, overlong key, or local symlink escape | Map to HTTP `400 Bad Request` |
| `StorageNotFoundError` | `key: string` | Missing object in `getOrThrow()`, `copy()`, or `move()` | Map to HTTP `404 Not Found` |
| `StorageDriverError` | `operation: StorageOperation`, `driver: string`, `cause?` | Underlying driver I/O error, disk full, S3 network timeout, or permission error | Log structured error with `cause`; retry/circuit-break or return `502` / `503` |
| `StorageCapabilityError` | `capability: string`, `driver: string` | Unsupported capability (e.g. unconfigured `presign()`, or non-empty `customMetadata` on `S3StorageDriver`) | Fall back to server-proxied streaming or adjust disk config |
| `StorageSizeLimitError` | `maxBytes: number`, `actualBytes?: number` | Exceeds `StorageOptions.maxObjectSize` or `MemoryStorageDriver` `maxBytes` / `maxObjects` | Map to HTTP `413 Payload Too Large` or `400` |
| `StorageClosedError` | `cause?` | Calling any method on a closed `Storage`, scoped view, or `StorageManager` | Return `503 Service Unavailable` during shutdown drain |

### Example: Centralized HTTP Error Mapper

```ts
import {
  BadRequestError,
  NotFoundError,
  ServiceUnavailableError,
} from "@sunxjs/http";
import {
  StorageClosedError,
  StorageDriverError,
  StorageKeyError,
  StorageNotFoundError,
  StorageSizeLimitError,
} from "@sunxjs/storage";

export function rethrowAsHttpError(error: unknown): never {
  if (error instanceof StorageKeyError) {
    throw new BadRequestError("Invalid storage object key.");
  }
  if (error instanceof StorageSizeLimitError) {
    throw new BadRequestError(`Object exceeds maximum size (${error.maxBytes} bytes).`);
  }
  if (error instanceof StorageNotFoundError) {
    throw new NotFoundError(`Object "${error.key}" not found.`);
  }
  if (error instanceof StorageClosedError || error instanceof StorageDriverError) {
    throw new ServiceUnavailableError("Storage backend temporarily unavailable.");
  }
  throw error;
}
```

---

## Next Steps

Validate your custom drivers and decorators against all 10 core contracts in one line: **[Contract Testing](/en/infra/storage/testing)**.
