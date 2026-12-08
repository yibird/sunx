---
title: Streaming, Security & Multi-Disk
---

# Streaming, Security & Multi-Disk

In production, reliability rarely comes down to basic `put` and `get` calls — it comes down to five real-world concerns: keeping large files from OOMing the server, blocking path traversal and symlink escapes, offloading large uploads directly to S3/R2 via presigned URLs, paginating millions of objects cheaply, and shutting down cleanly without dangling handles.

This chapter walks through all five.

---

## 1. Large-File Streaming & HTTP 206 Range Reads

### End-to-End Streaming Without Full Buffering

`Storage.put()` accepts standard Web `ReadableStream<Uint8Array>` payloads, and `Storage.get()` / `Storage.getStream()` return `ReadableStream<Uint8Array>`:

- **`LocalStorageDriver`**: streams chunks through `Bun.file(tmpPath).writer()` into a sibling temp file and atomically renames it into place; reads stream directly via `Bun.file(path).stream()`.
- **`S3StorageDriver`**: streams uploads through `Bun.S3Client`'s `file.writer()` multipart uploader (`partSize`, `queueSize`, and `retry` are configurable) and explicitly aborts multipart uploads on error; reads stream directly via `file.stream()`.

### Half-Open `Range` Partial Reads

`get()`, `getOrThrow()`, `getBytes()`, `getText()`, and `getStream()` all accept `options.range: { start, end? }`:

- Semantics match `Blob.slice(start, end)` and `Uint8Array.subarray(start, end)`: **`start` is inclusive (0-based), `end` is exclusive**; omitting `end` reads to EOF.
- When `start >= object.size` or `start === end`, all built-in drivers (including `S3StorageDriver`) return a **0-byte empty stream** directly instead of triggering S3 `416 InvalidRange`. Reading a 0-byte object on S3 also skips issuing an unnecessary GET request.
- Invalid ranges (negative `start`, `end < start`, or non-integers) fail fast with `StorageConfigurationError` (`SXT7001`) before touching any driver.

### Production Example: HTTP 206 Video / Resumable Download Controller

```ts
import { Injectable } from "@sunx/core";
import { Controller, Get, NotFoundError, type Input } from "@sunx/http";
import { Storage } from "@sunx/storage";

@Injectable(Storage)
@Controller("/media")
export class MediaStreamController {
  constructor(private readonly storage: Storage) {}

  @Get("/:key")
  async streamMedia(input: Input<{}, "/media/:key">) {
    const key = `videos/${input.params.key}`;
    const meta = await this.storage.stat(key);
    if (!meta) throw new NotFoundError("Media object not found.");

    const rangeHeader = input.headers.get("range");
    const contentType = meta.contentType ?? "application/octet-stream";

    // No Range header: stream the full object (200 OK)
    if (!rangeHeader) {
      const obj = await this.storage.getOrThrow(key);
      return new Response(obj.body, {
        status: 200,
        headers: {
          "Content-Type": contentType,
          "Content-Length": String(meta.size),
          "Accept-Ranges": "bytes",
          ...(meta.etag ? { ETag: meta.etag } : {}),
        },
      });
    }

    // Parse standard HTTP Range: bytes=<start>-<end?> (inclusive -> half-open end + 1)
    const match = /^bytes=(\d+)-(\d*)$/.exec(rangeHeader.trim());
    if (!match || meta.size === 0) {
      return new Response(null, {
        status: 416,
        headers: { "Content-Range": `bytes */${meta.size}` },
      });
    }

    const start = Number(match[1]);
    const inclusiveEnd = match[2] ? Math.min(Number(match[2]), meta.size - 1) : meta.size - 1;
    if (start > inclusiveEnd || start >= meta.size) {
      return new Response(null, {
        status: 416,
        headers: { "Content-Range": `bytes */${meta.size}` },
      });
    }

    // StorageRange is half-open [start, inclusiveEnd + 1)
    const slice = await this.storage.getOrThrow(key, {
      range: { start, end: inclusiveEnd + 1 },
    });
    const chunkLength = inclusiveEnd - start + 1;

    return new Response(slice.body, {
      status: 206,
      headers: {
        "Content-Type": contentType,
        "Content-Length": String(chunkLength),
        "Content-Range": `bytes ${start}-${inclusiveEnd}/${meta.size}`,
        "Accept-Ranges": "bytes",
        ...(meta.etag ? { ETag: meta.etag } : {}),
      },
    });
  }
}
```

---

## 2. Streaming Size Enforcement (`maxObjectSize` OOM Guard)

Relying solely on the HTTP `Content-Length` header is unsafe for untrusted uploads (`Transfer-Encoding: chunked` omits it, and clients can spoof it). Configuring `maxObjectSize` in `StorageOptions` protects every write path inside the facade:

- **Known-size payloads** (`string`, `Uint8Array`, `ArrayBuffer`, `ArrayBufferView`, `Blob`): rejected immediately before the driver is called with `StorageSizeLimitError` (`SXT7006`).
- **Streaming payloads** (`ReadableStream<Uint8Array>`): wrapped in a chunk-counting pass-through stream. The moment cumulative bytes exceed `maxObjectSize`, the facade **cancels the upstream stream immediately** and throws `StorageSizeLimitError` without buffering the file in memory.
- **`copy()` & `move()` are guarded too**: native `copy()` pre-checks source size via `stat()`, and fallback streaming copy both pre-checks metadata and enforces the chunk-counting stream guard.

:::info Memory Driver Capacity Guards

When using `MemoryStorageDriver` for tests or bounded scratch storage, you can additionally cap total memory with `maxBytes` and entry count with `maxObjects`; exceeding either throws `StorageSizeLimitError` (`SXT7006`).

:::

### Production Example: `@sunx/http` Multipart Upload Streaming to Storage

Combine [`@sunx/http`](/en/web/validation) `limits` (file count, max file size, MIME allowlist) with `Storage`'s streaming `maxObjectSize` and `scope()` to stream uploaded `File` payloads straight to storage:

```ts
import { Injectable } from "@sunx/core";
import {
  BadRequestError,
  Controller,
  Get,
  NotFoundError,
  Post,
  createSchemaAdapter,
  defineRouteSchemas,
  type Input,
} from "@sunx/http";
import { Storage, StorageManager, StorageSizeLimitError } from "@sunx/storage";

const uploadSchema = defineRouteSchemas({
  params: createSchemaAdapter<{ tenantId: string }>((raw) => {
    const id = (raw as Record<string, string>).tenantId;
    if (!id || !/^[a-z0-9-]+$/i.test(id)) {
      return { issues: [{ path: ["tenantId"], message: "Invalid tenantId" }] };
    }
    return { value: { tenantId: id } };
  }),
  body: createSchemaAdapter<{ file: File }>((raw) => {
    const file = (raw as Record<string, unknown>)?.file;
    if (!(file instanceof File)) {
      return { issues: [{ path: ["file"], message: "Expected multipart file field 'file'" }] };
    }
    return { value: { file } };
  }),
  limits: {
    maxFiles: 1,
    maxFileSize: 20 * 1024 * 1024, // Reject oversized uploads at HTTP layer (413)
    allowedMimeTypes: ["image/*", "application/pdf"], // Reject unsupported types (415)
  },
});

@Injectable(StorageManager)
@Controller("/tenants/:tenantId/files")
export class FileUploadController {
  private readonly uploads: Storage;

  constructor(storageManager: StorageManager) {
    this.uploads = storageManager.disk("uploads");
  }

  @Post("/", uploadSchema)
  async upload(input: Input<typeof uploadSchema>) {
    const { tenantId } = input.params;
    const { file } = input.body;
    const ext = file.name.includes(".") ? file.name.slice(file.name.lastIndexOf(".")).toLowerCase() : "";
    const objectKey = `${crypto.randomUUID()}${ext}`;

    // Sandbox to tenant prefix and stream File.stream() directly to the driver
    const tenantDisk = this.uploads.scope(`tenants/${tenantId}`);
    try {
      const metadata = await tenantDisk.put(objectKey, file.stream(), {
        contentType: file.type || undefined,
        customMetadata: { originalName: file.name },
      });
      return {
        key: metadata.key,
        size: metadata.size,
        contentType: metadata.contentType,
        etag: metadata.etag,
      };
    } catch (error) {
      if (error instanceof StorageSizeLimitError) {
        throw new BadRequestError("File exceeds storage size limit.");
      }
      throw error;
    }
  }

  @Get("/:key")
  async download(input: Input<{}, "/tenants/:tenantId/files/:key">) {
    const tenantDisk = this.uploads.scope(`tenants/${input.params.tenantId}`);
    const obj = await tenantDisk.get(input.params.key);
    if (!obj) throw new NotFoundError("File not found.");

    return new Response(obj.body, {
      headers: {
        "Content-Type": obj.metadata.contentType ?? "application/octet-stream",
        "Content-Length": String(obj.metadata.size),
        ...(obj.metadata.etag ? { ETag: obj.metadata.etag } : {}),
      },
    });
  }
}
```

---

## 3. `LocalStorageDriver` Security & Atomicity Guarantees

Filesystem storage has two notorious failure modes: **path traversal / symlink escape** and **concurrent readers seeing half-written files**. `LocalStorageDriver` defends against both by default:

### Options (`LocalStorageDriverOptions`)

| Option | Type | Default | Description |
|---|---|---|---|
| `root` | `string` | Required | Storage root directory (resolved to an absolute path via `path.resolve`; readable via `driver.root`) |
| `name` | `string` | `"local"` | Driver identifier used in diagnostics and telemetry |
| `cleanupEmptyDirs` | `boolean` | `false` | Prunes empty parent directories after deleting a file (strictly stops inside `root`; never deletes `root`) |
| `ensureRoot` | `boolean` | `true` | Automatically creates `root` recursively before writes/copies if it does not yet exist |
| `presign` | `(key, options?) => string \| Promise<string>` | `undefined` | Optional custom presigned URL callback (e.g., HMAC download gateway); omitting throws `StorageCapabilityError` |

### Four Always-On Protections (No Opt-In Flag Needed)

1. **Key Syntax Validation + Two-Layer Containment**:
   - `normalizeStorageKey()` rejects empty strings, NUL bytes `\0`, ASCII control characters (`0x00`–`0x1F` / `0x7F`), backslashes `\`, Windows drive prefixes (`C:`), UNC paths (`//server/share`), `.` / `..` segments, empty `//` segments, and trailing `/`.
   - `LocalStorageDriver` then performs lexical containment checks and walks segments with `lstat()`, calling `realpath()` only when a symlink is encountered to confirm its target remains strictly inside `realRoot`.
   - **Symlink escape & broken symlink protection**: any read, write, stat, delete, or copy traversing a broken symlink or a symlink pointing outside `root` is unconditionally rejected with `StorageKeyError` (`SXT7002`). Symlinks pointing *inside* `root` are safely followed, and `list()` guards against symlink directory cycles while silently skipping escaping or broken symlinks so external files are never exposed.
2. **Atomic Writes (Temp File + `rename`)**:
   - `put()` and `copy()` write to a sibling `.sunx-tmp-<uuid>` temporary file (re-validating the parent directory's `realpath` against concurrent symlink swaps), then atomically `rename()` into place. Temporary files are always cleaned up on failure and automatically ignored by `list()`.
3. **Sorted Early-Stop `list()`**:
   - Jumps directly to the deepest static prefix directory, sorts directory entries strictly in UTF-16 lexicographic order, skips keys before `cursor`, folds subdirectories when `delimiter` is set (ignoring empty folders), and halts as soon as `limit` is reached — avoiding full-tree `stat()` scans.
4. **Zero Sidecar Pollution**:
   - Infers `contentType` from extension and computes an O(1) `etag` from `size` and `mtimeMs` without writing hidden metadata files into your data directory.

---

## 4. `S3StorageDriver` Production Setup, Presigned URLs & Pagination

`S3StorageDriver` wraps Bun 1.4+'s native `Bun.S3Client` (zero AWS SDK dependency) and works out of the box with AWS S3, Cloudflare R2, MinIO, Alibaba OSS, and Tencent COS.

### Provider Configurations

```ts
import { S3StorageDriver } from "@sunx/storage";

// 1. Cloudflare R2 (production-tuned multipart & delete settings)
export const r2Driver = new S3StorageDriver({
  name: "r2-uploads",
  bucket: "app-uploads",
  region: "auto",
  endpoint: "https://<account-id>.r2.cloudflarestorage.com",
  accessKeyId: process.env.R2_ACCESS_KEY_ID,
  secretAccessKey: process.env.R2_SECRET_ACCESS_KEY,
  partSize: 8 * 1024 * 1024,         // Multipart chunk size (Bun default: 5 MiB)
  queueSize: 4,                       // Concurrent multipart parts (Bun default: 5)
  retry: 3,                           // Upload retry attempts (Bun default: 3)
  skipExistenceCheckOnDelete: true,   // Skip pre-DELETE HEAD check (halves delete requests)
});

// 2. MinIO / Self-hosted S3 gateway (path-style)
export const minioDriver = new S3StorageDriver({
  name: "minio-local",
  bucket: "dev-assets",
  region: "us-east-1",
  endpoint: "http://127.0.0.1:9000",
  accessKeyId: process.env.MINIO_ROOT_USER,
  secretAccessKey: process.env.MINIO_ROOT_PASSWORD,
  virtualHostedStyle: false,
});

// 3. Alibaba OSS (virtual-hosted style)
export const ossDriver = new S3StorageDriver({
  name: "aliyun-oss",
  bucket: "my-prod-bucket",
  region: "oss-cn-hangzhou",
  endpoint: "https://oss-cn-hangzhou.aliyuncs.com",
  accessKeyId: process.env.OSS_ACCESS_KEY_ID,
  secretAccessKey: process.env.OSS_ACCESS_KEY_SECRET,
  virtualHostedStyle: true,
  storageClass: "STANDARD",
});
```

:::tip Two High-Leverage Production Details

- **`skipExistenceCheckOnDelete` trade-off**: Because S3 `DELETE` returns `204` even for missing keys, the default `skipExistenceCheckOnDelete: false` performs a `HEAD` (`exists()`) first so `delete()` accurately reports whether the key existed. In bulk cleanup jobs where that boolean isn't needed, set `skipExistenceCheckOnDelete: true` to halve delete request count and latency.
- **Shared `Bun.S3Client` or offline test mocks**: pass an existing `Bun.S3Client` or `S3ClientLike` mock via `options.client`. `driver.ownsClient` becomes `false` and `close()` leaves the external client untouched.

:::

### Presigned URLs for Direct Browser Upload & Timed Download (`@sunx/http` Controller)

For large images, videos, or user attachments, issue short-lived presigned URLs so browsers upload directly to S3/R2 via `PUT` without consuming your API servers' bandwidth:

```ts
import { Injectable } from "@sunx/core";
import {
  Controller,
  Get,
  NotFoundError,
  Post,
  createSchemaAdapter,
  defineRouteSchemas,
  type Input,
} from "@sunx/http";
import { Storage, StorageManager } from "@sunx/storage";

const presignUploadSchema = defineRouteSchemas({
  body: createSchemaAdapter<{ filename: string; contentType: string }>((raw) => {
    const data = raw as Record<string, unknown>;
    if (typeof data?.filename !== "string" || typeof data?.contentType !== "string") {
      return { issues: [{ path: ["body"], message: "filename and contentType are required" }] };
    }
    return { value: { filename: data.filename, contentType: data.contentType } };
  }),
});

@Injectable(StorageManager)
@Controller("/api/uploads")
export class DirectUploadController {
  private readonly uploads: Storage;

  constructor(storageManager: StorageManager) {
    this.uploads = storageManager.disk("uploads");
  }

  /** 1. Issue a 5-minute presigned PUT URL for direct browser-to-S3 upload */
  @Post("/presign", presignUploadSchema)
  async createUploadUrl(input: Input<typeof presignUploadSchema>) {
    const { filename, contentType } = input.body;
    const ext = filename.includes(".") ? filename.slice(filename.lastIndexOf(".")).toLowerCase() : "";
    const key = `direct/${new Date().toISOString().slice(0, 10)}/${crypto.randomUUID()}${ext}`;

    const uploadUrl = await this.uploads.presign(key, {
      method: "PUT",
      expiresInSeconds: 300,
      contentType, // Locks the signed Content-Type header
    });

    return {
      key,
      method: "PUT",
      uploadUrl,
      requiredHeaders: { "Content-Type": contentType },
      expiresInSeconds: 300,
    };
  }

  /** 2. Verify object exists, then issue a 2-minute presigned GET download URL */
  @Get("/:key/download-url")
  async createDownloadUrl(input: Input<{}, "/api/uploads/:key/download-url">) {
    const key = `direct/${input.params.key}`;
    const meta = await this.uploads.stat(key);
    if (!meta) throw new NotFoundError("Object does not exist.");

    const downloadUrl = await this.uploads.presign(key, {
      method: "GET",
      expiresInSeconds: 120,
      contentDisposition: `attachment; filename="${input.params.key}"`,
    });

    return {
      downloadUrl,
      size: meta.size,
      contentType: meta.contentType,
      expiresInSeconds: 120,
    };
  }
}
```

### Cursor Pagination & Prefix Folding (`list()` & `listAll()`)

Every built-in driver aligns `list()` with S3 `ListObjectsV2` (`prefix`, `delimiter`, `limit` defaulting to `1000`, and `cursor`), and the `Storage` facade automatically strips the active namespace prefix from returned keys and prefixes:

```ts
// Option 1: Manual cursor pagination with "/" folder folding
let cursor: string | undefined;
do {
  const page = await storage.list({
    prefix: "invoices/2026/",
    delimiter: "/",
    limit: 100,
    cursor,
  });

  for (const dir of page.prefixes) {
    console.log("Folder prefix:", dir); // e.g. "invoices/2026/01/"
  }
  for (const obj of page.objects) {
    console.log("Object:", obj.key, obj.size);
  }
  cursor = page.truncated ? page.cursor : undefined;
} while (cursor);

// Option 2: Walk every page automatically with listAll()
for await (const obj of storage.listAll({ prefix: "invoices/2026/", limit: 500 })) {
  console.log(obj.key, obj.etag);
}
```

---

## 5. Namespace Isolation, Ownership & Graceful Shutdown

### Static `prefix` vs. Dynamic `scope(prefix)`

- **Static `prefix`**: configured on `StorageOptions` (e.g. `prefix: "reports"`) to partition a shared bucket by domain.
- **Dynamic `scope(subPrefix)`**: creates a zero-cost sandboxed view (e.g. `storage.scope(\`tenants/\${tenantId}\`)`) that can be nested arbitrarily. All `put`, `get`, `list`, `copy`, `move`, `delete`, and `presign` calls stay strictly inside that prefix, while returned metadata and `list()` results strip the prefix back to logical keys.
- **Key length & leading slash**: `maxKeyLength` (default `1024` UTF-8 bytes) bounds the full physical key including prefixes; `allowLeadingSlash` (default `true`) strips a single leading `/`.

### Ownership & Lifecycle Rules

Both `Storage` and `StorageManager` implement `@sunx/core`'s `OnApplicationShutdown`, `OnModuleDestroy`, `Disposable` (`dispose()`), and standard `AsyncDisposable` (`[Symbol.asyncDispose]()`). Every close entry point is **idempotent**:

| Scenario | Ownership Rule | Behavior on `close()` |
|---|---|---|
| `createStorage()` (no `driver` passed) | Defaults to `ownsDriver: true` | Closes the internally created `MemoryStorageDriver` |
| `createStorage({ driver })` (external driver) | Defaults to `ownsDriver: false` | Marks `Storage` as `closed` **without** closing the external driver; pass `ownsDriver: true` to hand over ownership |
| `storage.scope("tenants/t1")` (scoped view) | Always `ownsDriver: false` | Closing a child view closes **only that view** without touching the root `Storage` or sibling views; closing the root `Storage` immediately closes all child views |
| `StorageManager` disk defined via `StorageOptions` | Owned by the manager | `manager.close()` closes every managed disk (collecting multiple errors into an `AggregateError`) |
| `StorageManager` disk passed as a pre-built `Storage` | Externally owned | `manager.close()` leaves externally constructed `Storage` instances untouched |

:::warning Post-Close Guard

Calling any method on a closed `Storage`, scoped view, or `StorageManager` (such as `manager.disk()` or `storage.get()`) immediately throws `StorageClosedError` (`SXT7007`), preventing stray writes during shutdown drain.

:::

---

## 6. Complete Error Code Reference (`STORAGE_ERROR_CODES`)

All errors extend `StorageError` and expose a stable `code` (`SXT7xxx`). Branch on `error.code` or `instanceof` rather than parsing `error.message`:

| Code | Error Class | Extra Fields | Typical Cause | Recommended Handling |
|---|---|---|---|---|
| `SXT7000` | `StorageError` | `cause?` | Base storage error; also thrown when `getJson()` encounters invalid JSON (`cause: SyntaxError`) | Fallback 500 or alert on corrupt payload |
| `SXT7001` | `StorageConfigurationError` | `cause?` | Invalid options, disk name, `StorageRange`, `list` params, `presign` method, or driver object | Fail fast at startup or fix caller arguments |
| `SXT7002` | `StorageKeyError` | `cause?` | Empty key/prefix, control chars / `\` / `..` / drive prefix / UNC, overlong key, or local symlink escape | Treat as invalid user input (`400 Bad Request`) |
| `SXT7003` | `StorageNotFoundError` | `key` | Missing object in `getOrThrow()`, `copy()`, or `move()` | Map to HTTP `404 Not Found` |
| `SXT7004` | `StorageDriverError` | `operation`, `driver`, `cause?` | Underlying driver I/O error, disk full, S3 network timeout, or auth error | Log structured error with `cause`; retry/circuit-break or return `502`/`503` |
| `SXT7005` | `StorageCapabilityError` | `capability`, `driver` | Unsupported driver capability (e.g., `presign()` on unconfigured local/memory/encrypted driver) | Fall back to server-proxied streaming or review disk config |
| `SXT7006` | `StorageSizeLimitError` | `maxBytes`, `actualBytes?` | Exceeds `StorageOptions.maxObjectSize` or `MemoryStorageDriver` `maxBytes` / `maxObjects` | Map to HTTP `413 Payload Too Large` or `400` |
| `SXT7007` | `StorageClosedError` | `cause?` | Operating on a closed `Storage`, scoped view, or `StorageManager` | Return `503 Service Unavailable` during shutdown drain |

---

## Next Steps

Need a custom database/HTTP storage driver, a decorator adding transparent encryption to any driver, custom telemetry observers, or driver contract tests? Continue to **[Custom Drivers & Extensions](./custom-extensions)**.
