---
title: Built-in Drivers
---

# Built-in Drivers

`@sunxjs/storage` ships with three zero-dependency drivers covering **unit testing / bounded scratch memory**, **single-node local disks / attached volumes**, and **cloud S3-compatible object storage**. Because all three implement the exact same `StorageDriver` contract, switching backends across environments is purely a startup configuration change.

## Driver Comparison

| Capability | `MemoryStorageDriver` | `LocalStorageDriver` | `S3StorageDriver` |
| --- | --- | --- | --- |
| **Underlying Engine** | In-process `Map` + `Uint8Array` | `Bun.file` / `Bun.write` + `node:fs/promises` | Bun 1.5+ native `Bun.S3Client` |
| **Persistence** | Volatile in-process memory | Local filesystem / NFS / EBS | Distributed object storage (S3 / R2 / MinIO / OSS / COS) |
| **Native `copy()`** | Yes (deep byte copy) | Yes (`copyFile` + atomic `rename`) | No (facade automatically falls back to streaming `get → put`) |
| **Native `deleteMany()`** | Yes | Yes (dedup + concurrency `16`) | Yes (dedup + concurrency `16`) |
| **`presign()`** | Optional custom callback | Optional custom callback | Native (`GET` / `PUT` / `HEAD` / `DELETE`) |
| **`customMetadata`** | Stored in memory | On-demand atomic `.meta.json` sidecar | Not supported (non-empty map throws `StorageCapabilityError`) |
| **ETag** | SHA-256 content hash | O(1) derived from `size` and modification time | Returned by remote object store |
| **Best Fit** | Unit tests, prototypes, bounded scratch cache | Single-node deployments, mounted volumes, local temp disks | Stateless multi-replica production services & large media |

---

## 1. `MemoryStorageDriver`

Zero-I/O, deterministic in-memory storage with optional total byte and object-count caps — ideal for unit tests, CI, and short-lived scratch storage.

### Options (`MemoryStorageDriverOptions`)

| Option | Type | Default | Description |
| --- | --- | --- | --- |
| `name` | `string` | `"memory"` | Stable driver identifier used in diagnostics and observations |
| `maxKeyLength` | `number` | `1024` | Max UTF-8 byte length for keys and prefixes (positive integer) |
| `maxBytes` | `number` | `undefined` (unlimited) | Total in-memory byte budget; throws `StorageSizeLimitError` when exceeded |
| `maxObjects` | `number` | `undefined` (unlimited) | Max stored object count; checked eagerly before consuming streams and throws `StorageSizeLimitError` |
| `presign` | `(key: string, options?: StoragePresignOptions) => string \| Promise<string>` | `undefined` | Optional custom presigned URL callback (handy for testing upload/download flows); throws `StorageCapabilityError` when omitted |

### Inspection & Control Members

| Member | Type | Description |
| --- | --- | --- |
| `size` / `objectCount` | `number` | Current number of stored objects (equivalent getters) |
| `usedBytes` | `number` | Current total bytes stored across all entries |
| `clear()` | `void` | Removes all entries and resets `usedBytes` to `0` |
| `close()` | `void` | Calls `clear()` idempotently |

### Example: Bounded Scratch Cache & Mock Presigner

```ts
import { createStorage, MemoryStorageDriver } from "@sunxjs/storage";

const driver = new MemoryStorageDriver({
  name: "mem-scratch",
  maxBytes: 32 * 1024 * 1024, // 32 MiB cap
  maxObjects: 5000,
  presign: (key, opts) =>
    `https://mock-cdn.local/${key}?method=${opts?.method ?? "GET"}&ttl=${opts?.expiresInSeconds ?? 900}`,
});

await using storage = createStorage({ driver, ownsDriver: true });
await storage.put("jobs/result.json", JSON.stringify({ ok: true }));
console.log("Objects:", driver.objectCount, "Bytes:", driver.usedBytes);

const url = await storage.presign("jobs/result.json", { expiresInSeconds: 60 });
console.log("Mock presigned URL:", url);
```

---

## 2. `LocalStorageDriver`

Built on Bun's native `Bun.file` / `Bun.write` and `node:fs/promises`, combining local deployment simplicity with production-grade filesystem safety.

### Options (`LocalStorageDriverOptions`)

| Option | Type | Default | Description |
| --- | --- | --- | --- |
| `root` | `string` | **Required** | Storage root directory (resolved via `path.resolve`; exposed as readonly `driver.root`) |
| `name` | `string` | `"local"` | Driver identifier |
| `maxKeyLength` | `number` | `1024` | Max UTF-8 byte length for keys and prefixes (positive integer) |
| `cleanupEmptyDirs` | `boolean` | `false` | Prunes empty parent directories after deletes (strictly stops inside `root`; never deletes `root`) |
| `ensureRoot` | `boolean` | `true` | Automatically creates `root` recursively before writes/copies if missing |
| `presign` | `(key: string, options?: StoragePresignOptions) => string \| Promise<string>` | `undefined` | Optional custom URL signer (e.g. HMAC download gateway); throws `StorageCapabilityError` when omitted |

### Four Always-On Guarantees

1. **Two-Layer Path Containment & Symlink Escape Defense**:
   - Runs `normalizeStorageKey()` and lexical containment first, then walks segments via `lstat()`, calling `realpath()` only on symlinks to ensure targets remain strictly inside `realRoot`.
   - Any read, write, stat, delete, or copy traversing a broken symlink or a symlink pointing outside `root` fails unconditionally with `StorageKeyError`. Symlinks targeting *inside* `root` are safely followed.
   - `list()` detects symlink directory cycles via an `ancestors` set and silently ignores broken or escaping symlinks so external files are never leaked.
2. **Atomic Writes (Temp File + `rename`)**:
   - `put()` (including `ReadableStream` streaming writes) and `copy()` write to a sibling `.sunx-tmp-<uuid>` file before atomically renaming it into place. Failures always remove temp files, and `list()` hides all `.sunx-tmp-*` entries from readers.
3. **On-Demand Atomic `.meta.json` Sidecars**:
   - Writes a lightweight `<file>.meta.json` sidecar **only when needed** — when non-empty `customMetadata` is provided or an explicit `contentType` differs from `inferContentType(key)`. Standard writes incur zero extra files.
   - Sidecars are written atomically, cleaned up automatically on delete or plain overwrite, and hidden from `list()`.
4. **Sorted Early-Stop `list()`**:
   - Jumps directly to the deepest static prefix directory, sorts entries in strict UTF-16 lexicographic order, skips keys before `cursor`, folds subdirectories when `delimiter` is provided (ignoring empty directories), and stops immediately once `limit` is reached.

### Example: Local Storage with Custom HMAC Presigned URLs

```ts
import { createStorage, LocalStorageDriver } from "@sunxjs/storage";

const signingSecret = process.env.DOWNLOAD_SIGN_SECRET ?? "dev-secret";

const localDriver = new LocalStorageDriver({
  name: "local-uploads",
  root: "./data/uploads",
  cleanupEmptyDirs: true,
  ensureRoot: true,
  presign: (key, opts) => {
    const exp = Math.floor(Date.now() / 1000) + (opts?.expiresInSeconds ?? 900);
    const method = opts?.method ?? "GET";
    const sig = new Bun.CryptoHasher("sha256", signingSecret)
      .update(`${method}:${key}:${exp}`)
      .digest("hex");
    return `https://files.example.com/signed/${encodeURIComponent(key)}?exp=${exp}&sig=${sig}`;
  },
});

const storage = createStorage({ driver: localDriver, maxObjectSize: 50 * 1024 * 1024 });
console.log("Resolved root:", localDriver.root);
```

---

## 3. `S3StorageDriver`

Wraps Bun 1.5+'s native `Bun.S3Client` (zero AWS SDK dependency) and works out of the box with AWS S3, Cloudflare R2, MinIO, Alibaba OSS, and Tencent COS.

### Options (`S3StorageDriverOptions`)

| Option | Type | Default | Description |
| --- | --- | --- | --- |
| `name` | `string` | `"s3"` | Driver identifier |
| `maxKeyLength` | `number` | `1024` | Max UTF-8 byte length for keys and prefixes (positive integer) |
| `client` | `S3ClientLike` | `undefined` | Inject an existing `Bun.S3Client` or offline mock (`driver.ownsClient` becomes `false`) |
| `bucket` | `string` | Env fallback | Bucket name passed to `new Bun.S3Client()` when `client` is omitted |
| `region` | `string` | Env fallback | Bucket region (typically `"auto"` for Cloudflare R2) |
| `endpoint` | `string` | Env fallback | Custom S3-compatible endpoint URL |
| `accessKeyId` | `string` | Env fallback | Access key ID |
| `secretAccessKey` | `string` | Env fallback | Secret access key |
| `sessionToken` | `string` | `undefined` | Temporary STS session token |
| `virtualHostedStyle` | `boolean` | `undefined` | Virtual-hosted URL style (`false` for local MinIO, `true` for Alibaba OSS) |
| `acl` | `StorageAcl` | `undefined` | Default object ACL (overridable per `put()` / `presign()`) |
| `storageClass` | `Bun.S3Options["storageClass"]` | `undefined` | Default storage class (e.g. `"STANDARD"`, `"STANDARD_IA"`) |
| `partSize` | `number` | Bun default `5 MiB` | Multipart upload chunk size in bytes (positive integer) |
| `queueSize` | `number` | Bun default `5` | Concurrent multipart upload count (positive integer) |
| `retry` | `number` | Bun default `3` | Upload retry count (non-negative integer) |
| `requestPayer` | `boolean` | `undefined` | Requester Pays bucket acknowledgement flag |
| `skipExistenceCheckOnDelete` | `boolean` | `false` | Skips the pre-`DELETE` `HEAD` existence check and returns `true`, halving delete requests |

### Cloud Provider Recipes

```ts
import { S3StorageDriver } from "@sunxjs/storage";

// 1. AWS S3 (supports standard AWS_* env vars automatically)
export const awsS3Driver = new S3StorageDriver({
  name: "aws-s3",
  bucket: process.env.AWS_BUCKET,
  region: process.env.AWS_REGION ?? "us-east-1",
  storageClass: "STANDARD",
});

// 2. Cloudflare R2 (tuned multipart & delete settings)
export const r2Driver = new S3StorageDriver({
  name: "r2-uploads",
  bucket: "app-uploads",
  region: "auto",
  endpoint: `https://${process.env.R2_ACCOUNT_ID}.r2.cloudflarestorage.com`,
  accessKeyId: process.env.R2_ACCESS_KEY_ID,
  secretAccessKey: process.env.R2_SECRET_ACCESS_KEY,
  partSize: 8 * 1024 * 1024,
  queueSize: 4,
  retry: 3,
  skipExistenceCheckOnDelete: true,
});

// 3. MinIO / Self-hosted local gateway (path-style)
export const minioDriver = new S3StorageDriver({
  name: "minio-local",
  bucket: "dev-assets",
  region: "us-east-1",
  endpoint: "http://127.0.0.1:9000",
  accessKeyId: process.env.MINIO_ROOT_USER,
  secretAccessKey: process.env.MINIO_ROOT_PASSWORD,
  virtualHostedStyle: false,
});

// 4. Alibaba OSS (virtual-hosted style)
export const ossDriver = new S3StorageDriver({
  name: "aliyun-oss",
  bucket: "my-prod-bucket",
  region: "oss-cn-hangzhou",
  endpoint: "https://oss-cn-hangzhou.aliyuncs.com",
  accessKeyId: process.env.OSS_ACCESS_KEY_ID,
  secretAccessKey: process.env.OSS_ACCESS_KEY_SECRET,
  virtualHostedStyle: true,
});
```

### Important `S3StorageDriver` Behavioral Notes

:::warning 4 Production S3 Details to Know

1. **Single-round-trip `get()` vs. `stat()`**: To avoid issuing an extra `HEAD` before every `GET`, `S3StorageDriver.get()` streams directly and reads the first chunk to detect `404 / NoSuchKey`. Consequently, `result.metadata.size` on `get()` reflects only the first chunk's byte length; call `stat(key)` whenever you need the authoritative total object size (such as for HTTP `Content-Length` or HTTP 206 `Content-Range`).
2. **`customMetadata` capability**: Bun's native `Bun.S3Client` does not expose custom user metadata headers, so passing a non-empty `customMetadata` map to `S3StorageDriver.put()` honestly throws `StorageCapabilityError("customMetadata", driver.name)`. Store business metadata in your database or alongside JSON manifests instead.
3. **`skipExistenceCheckOnDelete` trade-off**: Because S3 `DELETE` returns success even for missing keys, the default `false` sends a `HEAD` (`exists()`) first so `delete()` accurately returns whether the key existed. For bulk cleanup jobs where that boolean isn't needed, set `skipExistenceCheckOnDelete: true` to halve delete requests and latency.
4. **Streaming uploads & `copy()` fallback**: Passing a `ReadableStream<Uint8Array>` streams via `file.writer()` multipart uploads and aborts the multipart upload on error. `Storage.copy()` and `move()` automatically fall back to streaming `get → put` while enforcing `maxObjectSize`.

:::

---

## Next Steps

- Build HTTP 206 Range streaming, multipart uploads, and presigned browser uploads: **[Multi-Disk & Production Guide](/en/infra/storage/production-guide)**.
- Create custom drivers, transparent encryption decorators, or custom observers: **[Custom Drivers, Observability & Errors](/en/infra/storage/custom-extensions)**.
