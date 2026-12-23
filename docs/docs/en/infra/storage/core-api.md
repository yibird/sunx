---
title: Core Classes & Object API
---

# Core Classes & Object API

`@sunxjs/storage` exposes a small, tightly focused set of core classes and pure helpers:

- **`Storage` / `createStorage()`**: The unified object facade handling key validation, prefix sandboxing, size limits, metadata immutability, observability, and cleanup.
- **`StorageManager` / `createStorageManager()`**: Strongly typed registry managing multiple named disks.
- **`StorageModule`**: Dynamic module integrating `Storage` and `StorageManager` into `@sunxjs/core` DI (`forRoot` / `forRootAsync`).
- **5 Key & MIME Helpers**: `normalizeStorageKey`, `normalizeStoragePrefix`, `joinStorageKey`, `stripStoragePrefix`, and `inferContentType`.

---

## 1. `Storage` Facade API

Obtain a `Storage` instance via `createStorage(options?)`, by injecting `Storage`, or by calling `manager.disk("...")`.

### Readonly Properties

| Property | Type | Description |
| --- | --- | --- |
| `driverName` | `string` | Stable identifier of the underlying driver (e.g. `"memory"`, `"local"`, `"s3"`) |
| `prefix` | `string` | Active normalized namespace prefix (`""` when unscoped) |
| `closed` | `boolean` | Whether this instance (or its root `Storage`) has been closed |

### Write Methods

| Method Signature | Description |
| --- | --- |
| `put(key: string, data: StorageData, options?: StoragePutOptions): Promise<StorageObjectMetadata>` | Writes or overwrites an object and returns **deeply frozen** logical metadata. Accepts `string \| Uint8Array \| ArrayBuffer \| ArrayBufferView \| Blob \| ReadableStream<Uint8Array>` |
| `putJson(key: string, value: unknown, options?: StoragePutOptions): Promise<StorageObjectMetadata>` | Serializes `value` as UTF-8 JSON with default `contentType: "application/json; charset=utf-8"`. Throws `StorageConfigurationError` for `undefined` or non-JSON-serializable top-level values (e.g. functions/symbols), and `StorageError` (with `cause`) if `JSON.stringify` throws (e.g. circular references or `BigInt`) |

**`StoragePutOptions` Fields:**

| Field | Type | Description |
| --- | --- | --- |
| `contentType` | `string` | Explicit MIME type; inferred via `inferContentType(key)` when omitted |
| `contentDisposition` | `string` | Download header (e.g. `attachment; filename="report.pdf"`) |
| `contentEncoding` | `string` | Content encoding header (e.g. `"gzip"`) |
| `cacheControl` | `string` | Optional cache control header forwarded by supporting drivers |
| `acl` | `StorageAcl` | S3-compatible ACL (`"private"`, `"public-read"`, `"public-read-write"`, `"aws-exec-read"`, `"authenticated-read"`, `"bucket-owner-read"`, `"bucket-owner-full-control"`, `"log-delivery-write"`) |
| `customMetadata` | `Readonly<Record<string, string>>` | Custom string key-value metadata (persisted by `MemoryStorageDriver` and `LocalStorageDriver`; passing a non-empty map to `S3StorageDriver` throws `StorageCapabilityError`) |

### Read Methods

| Method Signature | When Missing | Description |
| --- | --- | --- |
| `get(key: string, options?: StorageGetOptions): Promise<StorageReadResult \| undefined>` | `undefined` | Returns frozen `{ body: ReadableStream<Uint8Array>, metadata: StorageObjectMetadata }` |
| `getOrThrow(key: string, options?: StorageGetOptions): Promise<StorageReadResult>` | Throws `StorageNotFoundError` | Same as `get()`, ideal when the object is expected to exist |
| `getBytes(key: string, options?: StorageGetOptions): Promise<Uint8Array \| undefined>` | `undefined` | Consumes the stream into a contiguous `Uint8Array` |
| `getText(key: string, options?: StorageGetOptions): Promise<string \| undefined>` | `undefined` | Decodes the full object as UTF-8 text |
| `getJson<T = unknown>(key: string, options?: StorageGetOptions): Promise<T \| undefined>` | `undefined` | Decodes and parses JSON; throws `StorageError` (`cause: SyntaxError`) on malformed JSON |
| `getStream(key: string, options?: StorageGetOptions): Promise<ReadableStream<Uint8Array> \| undefined>` | `undefined` | Returns the raw `ReadableStream<Uint8Array>` directly |

**`StorageGetOptions` & `StorageRange`:**

- `options.range?: { readonly start: number; readonly end?: number }`: half-open interval **`[start, end)`** matching `Blob.slice` and `Uint8Array.subarray`. `start` is 0-based inclusive, `end` is exclusive; omitting `end` reads to EOF.
- When `start >= size` or `start === end`, all built-in drivers return a **0-byte empty stream** without error.
- Negative `start`, `end < start`, or non-integer values throw `StorageConfigurationError` immediately.

### Metadata, Deletion, Copy & Move

| Method Signature | Description |
| --- | --- |
| `stat(key: string): Promise<StorageObjectMetadata \| undefined>` | Returns frozen metadata (`key`, `size`, `contentType?`, `etag?`, `lastModified?`, `customMetadata?`) or `undefined` |
| `exists(key: string): Promise<boolean>` | Checks whether an object exists |
| `delete(key: string): Promise<boolean>` | Deletes a single object; returns `true` if it existed and was removed, `false` otherwise |
| `deleteMany(keys: readonly string[]): Promise<number>` | Deduplicates keys and deletes in batch, returning the actual deleted count. Falls back to bounded-concurrency (`16`) `delete()` calls if the driver omits native `deleteMany()` |
| `copy(sourceKey: string, destinationKey: string, options?: StorageCopyOptions): Promise<StorageObjectMetadata>` | Copies an object; throws `StorageNotFoundError` if source is missing. Automatically falls back to streaming `get → put` (honoring `maxObjectSize`) when the driver has no native `copy()` |
| `move(sourceKey: string, destinationKey: string, options?: StorageCopyOptions): Promise<StorageObjectMetadata>` | Copies to destination first and **deletes source only after copy succeeds**; moving a key onto itself never deletes it (returns existing metadata if no override options are passed) |

`StorageCopyOptions` allows overriding `contentType`, `contentDisposition`, `contentEncoding`, `acl`, and `customMetadata` on the destination object.

### Listing, Presigning & Prefix Sandboxing

| Method Signature | Description |
| --- | --- |
| `list(options?: StorageListOptions): Promise<StorageListResult>` | Paginates by `prefix`, `delimiter` (typically `"/"`), `limit` (default `1000`), and `cursor`. Returns frozen `{ objects, prefixes, cursor?, truncated }` with the active namespace prefix automatically stripped |
| `listAll(options?: Omit<StorageListOptions, "cursor">): AsyncIterable<StorageObjectMetadata>` | Async iterable that automatically follows cursors across every page |
| `presign(key: string, options?: StoragePresignOptions): Promise<string>` | Generates a presigned URL (`method`: `"GET" \| "PUT" \| "HEAD" \| "DELETE"`, default `"GET"`; `expiresInSeconds`: defaults to `defaultPresignExpiresInSeconds`, `900`; plus optional `contentType`, `contentDisposition`, `acl`). Throws `StorageCapabilityError` if the driver does not support presigning |
| `scope(prefix: string): Storage` | Derives a lightweight sub-prefix sandbox view that can be nested arbitrarily (subject to `maxKeyLength`). Shares the underlying driver, observer list, and root lifecycle; closing a child view closes only that view without affecting the parent or sibling views |

### Lifecycle & Disposal

| Method | Description |
| --- | --- |
| `close(): Promise<void>` | Idempotently closes this instance; invokes `driver.close?.()` only if this is a root instance with `ownsDriver: true` |
| `onApplicationShutdown()` / `onModuleDestroy()` | `@sunxjs/core` lifecycle hooks triggered automatically on app shutdown or startup rollback |
| `dispose()` / `[Symbol.asyncDispose]()` | Supports `@sunxjs/core`'s `Disposable` contract and TypeScript `await using` |

:::warning Immutable Metadata Guarantee

Every `StorageObjectMetadata` (including nested `customMetadata`) and `StorageListResult` returned by `Storage` is frozen via `Object.freeze`. Shallow-copy before mutating any returned object.

:::

---

## 2. `StorageManager` Multi-Disk Registry API

Use `createStorageManager()` or multi-disk `StorageModule.forRoot({ disks: ... })` when an application partitions storage across multiple named disks.

| Member | Type / Signature | Description |
| --- | --- | --- |
| `defaultName` | `readonly Disks` | Name of the active default disk |
| `default` | `Storage` | Default disk instance; throws `StorageClosedError` once the manager is closed |
| `closed` | `boolean` | Whether the manager has been closed |
| `disk(name?: Disks)` | `Storage` | Returns the named disk (or default disk if omitted); throws `StorageConfigurationError` for unknown names and `StorageClosedError` when closed |
| `has(name: string)` | `name is Disks` | Type guard checking whether a disk name is registered |
| `names()` | `readonly Disks[]` | Frozen list of all registered disk names |
| `close()` | `Promise<void>` | Idempotently closes every disk created by this manager (leaving pre-built external `Storage` instances untouched); aggregates multiple close failures into `AggregateError` |
| Lifecycle hooks | `onApplicationShutdown` / `onModuleDestroy` / `dispose` / `[Symbol.asyncDispose]` | All delegate idempotently to `close()` |

### Default Disk Resolution Rules

1. If `default` is explicitly specified, it must exist in `disks` or construction fails immediately with `StorageConfigurationError`.
2. If omitted and `"default"` exists in `disks`, `"default"` is selected.
3. If omitted and `disks` has exactly one entry, that entry becomes the default.
4. If multiple disks are configured without `"default"` or an explicit `default` option, construction fails fast with `StorageConfigurationError`.

---

## 3. Key Normalization & MIME Helpers

Five pure, side-effect-free helper functions are exported from `@sunxjs/storage` so custom drivers, CDN signers, and guards share the exact same rules as the `Storage` facade:

| Function Signature | Description |
| --- | --- |
| `normalizeStorageKey(key: string, options?: NormalizeStorageKeyOptions): string` | Validates and normalizes an object key; strips a single leading `/` by default and rejects trailing `/` and unsafe paths |
| `normalizeStoragePrefix(prefix: string \| undefined, options?: NormalizeStoragePrefixOptions): string` | Normalizes a prefix (`undefined` / `""` → `""`); strips trailing `/` by default, or keeps a single trailing `/` when `preserveTrailingSlash: true` (for `list()` directory boundaries) |
| `joinStorageKey(prefix: string \| undefined, key: string, options?: NormalizeStorageKeyOptions): string` | Safely joins prefix and logical key into a physical key while enforcing combined UTF-8 byte length `<= maxKeyLength` |
| `stripStoragePrefix(physicalKey: string, prefix: string \| undefined, options?: NormalizeStorageKeyOptions): string \| undefined` | Strips a namespace prefix back to a logical key; safely returns `undefined` if outside the prefix boundary |
| `inferContentType(key: string): string \| undefined` | Infers MIME type from file extension (37 built-in text, config, image, audio, video, font, document, and archive extensions); returns `undefined` for missing or unknown extensions |

### Rejected Key Patterns (`StorageKeyError`)

| Invalid Pattern | Example | Reason |
| --- | --- | --- |
| Empty or non-string | `""`, `undefined` | Key must be a non-empty string |
| NUL or ASCII control chars | `"a\0b.txt"`, `"a\nb.txt"` | Blocks `0x00–0x1F` and `0x7F` injection |
| Backslash separator | `"dir\\file.txt"` | Requires forward slash `/` separators |
| Dot traversal segments | `"../secret"`, `"a/./b"` | Blocks `.` and `..` path segments |
| Windows drive or UNC path | `"C:/foo"`, `"//server/share"` | Prevents cross-platform absolute/UNC paths |
| Empty segments or `//` | `"a//b.txt"`, `"//a.txt"` | Eliminates path ambiguity |
| Trailing slash on keys | `"folder/"` | Object keys cannot end with `/` (use `normalizeStoragePrefix` with `preserveTrailingSlash: true` for directory prefixes) |
| Disallowed leading slash | `"/a.txt"` (`allowLeadingSlash: false`) | Strictly forbids leading `/` when disabled |
| Overlong UTF-8 byte length | Exceeds `maxKeyLength` (default `1024`) | Aligns with S3 object key byte limit |

---

## 4. Runnable Demo: JSON Helpers, Range Reads, Nested `scope()` & Key Utilities

```ts
// core-api-demo.ts — Run with: bun run core-api-demo.ts
import {
  createStorage,
  inferContentType,
  joinStorageKey,
  normalizeStorageKey,
  normalizeStoragePrefix,
  stripStoragePrefix,
} from "@sunxjs/storage";

await using root = createStorage({ prefix: "saas" });

// 1. Nested scope() sandboxing: physical keys resolve under saas/tenants/acme/exports/...
const acmeExports = root.scope("tenants/acme").scope("exports");
console.log("Scoped prefix:", acmeExports.prefix); // "saas/tenants/acme/exports"

// 2. putJson / getJson with customMetadata
await acmeExports.putJson("2026/q1.json", { orders: 1280, revenue: 492000 }, {
  customMetadata: { generatedBy: "billing-worker" },
});
const report = await acmeExports.getJson<{ orders: number; revenue: number }>("2026/q1.json");
const meta = await acmeExports.stat("2026/q1.json");
console.log("Report:", report, "Logical key:", meta?.key, "Metadata:", meta?.customMetadata);

// 3. Half-open Range slicing: [start, end)
await acmeExports.put("2026/log.txt", "0123456789abcdef");
const slice = await acmeExports.getText("2026/log.txt", { range: { start: 4, end: 10 } });
const tail = await acmeExports.getText("2026/log.txt", { range: { start: 10 } });
console.log("Slice:", slice, "Tail:", tail); // "456789" "abcdef"

// 4. Listing scoped objects
const page = await acmeExports.list({ prefix: "2026/", limit: 10 });
console.log("Objects under 2026/:", page.objects.map((o) => o.key));

// 5. All 5 exported key & MIME pure helpers
const normalized = normalizeStorageKey("/avatars/u-42.webp"); // "avatars/u-42.webp"
const ns = normalizeStoragePrefix("/tenants/acme/"); // "tenants/acme"
const dirPrefix = normalizeStoragePrefix("logs/2026/", { preserveTrailingSlash: true }); // "logs/2026/"
const physical = joinStorageKey(ns, normalized); // "tenants/acme/avatars/u-42.webp"
const logical = stripStoragePrefix(physical, ns); // "avatars/u-42.webp"
const mime = inferContentType("assets/logo.svg"); // "image/svg+xml"
console.log({ normalized, ns, dirPrefix, physical, logical, mime });
```

---

## Next Steps

- Dive into all three built-in drivers, provider configs, and edge cases: **[Built-in Drivers](/en/infra/storage/drivers)**.
- Explore HTTP 206 Range playback, streaming uploads, and presigned URLs: **[Multi-Disk & Production Guide](/en/infra/storage/production-guide)**.
