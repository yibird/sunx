---
title: Multi-Disk & Production Guide
---

# Multi-Disk & Production Guide

In production, storage reliability rarely comes down to basic `put` and `get` calls — it comes down to six engineering concerns: partitioning public/private/scratch disks cleanly, streaming large files with HTTP 206 Range support without OOMs, enforcing streaming upload caps with `maxObjectSize`, offloading uploads directly to S3/R2 via presigned URLs, paginating millions of keys cheaply, and shutting down cleanly with clear resource ownership.

---

## 1. Multi-Disk Architecture & Tenant Sandboxing

Production services typically separate disks by visibility, retention, and storage tier, then layer `prefix` and dynamic `scope()` on top for multi-tenant isolation:

| Disk Name | Recommended Driver | Scope & Limits | Typical Usage |
| --- | --- | --- | --- |
| `public` (default) | `S3StorageDriver` (R2 / OSS + CDN) | `acl: "public-read"`, `maxObjectSize: 10 MiB` | Avatars, product images, public static assets |
| `private` | `S3StorageDriver` (private bucket) | `defaultPresignExpiresInSeconds: 300` | Contracts, invoices, compliance archives (short-lived presigned access only) |
| `scratch` | `LocalStorageDriver` (fast local volume) | `cleanupEmptyDirs: true`, `ownsDriver: true` | Video transcoding, report assembly, short-lived temp files |

- **Static `prefix`**: Set in `StorageOptions` (e.g. `prefix: "reports"`) so multiple domains safely share one bucket.
- **Dynamic `scope(subPrefix)`**: Derives a zero-cost per-tenant or per-user sandbox (e.g. `disk.scope(\`tenants/\${tenantId}\`)`) with arbitrary nesting; all operations stay strictly inside that boundary and returned metadata strips the prefix back to logical keys.

---

## 2. Large-File Streaming & HTTP 206 Range Playback

### End-to-End Streaming Without Buffering

- `Storage.put()` accepts standard Web `ReadableStream<Uint8Array>`: `LocalStorageDriver` streams chunks to `.sunx-tmp-<uuid>` and atomically renames; `S3StorageDriver` streams multipart chunks through `file.writer()` and aborts on failure.
- `Storage.get()` and `Storage.getStream()` return `ReadableStream<Uint8Array>`, ready to pass directly into `new Response(stream)`.

### Half-Open `Range` Partial Reads

`get()`, `getOrThrow()`, `getBytes()`, `getText()`, and `getStream()` all accept `options.range: { start, end? }`:

- **`start` is 0-based inclusive, `end` is exclusive** (matching `Blob.slice`); omitting `end` reads to EOF.
- Standard HTTP `Range: bytes=0-99` is **inclusive**, so convert to `{ start: 0, end: 100 }` (`inclusiveEnd + 1`).
- When `start >= size` or `start === end`, every built-in driver returns a 0-byte empty stream directly instead of triggering S3 `416 InvalidRange`.

### Production Example: HTTP 206 Video / Resumable Download Controller

```ts
import { Injectable } from "@sunxjs/core";
import { Controller, Get, NotFoundError, type RouteContext } from "@sunxjs/http";
import { Storage } from "@sunxjs/storage";

@Injectable(Storage)
@Controller("/media")
export class MediaStreamController {
  constructor(private readonly storage: Storage) {}

  @Get("/:key")
  async streamMedia(ctx: RouteContext<"/media/:key">) {
    const key = `videos/${ctx.params.key}`;
    // Call stat() first to get the authoritative total size across all drivers (including S3)
    const meta = await this.storage.stat(key);
    if (!meta) throw new NotFoundError("Media object not found.");

    const rangeHeader = ctx.headers.get("range");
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

    // Parse standard HTTP Range: bytes=<start>-<end?>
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

    // HTTP inclusive [start, inclusiveEnd] -> StorageRange half-open [start, inclusiveEnd + 1)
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

## 3. Streaming Size Guard (`maxObjectSize`) & Multipart Uploads

HTTP `Content-Length` alone cannot be trusted for untrusted uploads (`Transfer-Encoding: chunked` omits it, and clients can spoof it). Setting `StorageOptions.maxObjectSize` guards every write path inside the facade:

- **Known-size payloads** (`string`, `Uint8Array`, `ArrayBuffer`, `ArrayBufferView`, `Blob`): rejected immediately with `StorageSizeLimitError` before calling the driver.
- **Streaming payloads** (`ReadableStream<Uint8Array>`): wrapped in a chunk-counting pass-through stream that **cancels the upstream stream immediately** and throws `StorageSizeLimitError` the instant cumulative bytes exceed the limit — without buffering in memory.
- **`copy()` & `move()`**: native `copy()` pre-checks source size via `stat()`; streaming fallback copy enforces both pre-check and chunk-counting stream guard.

### Production Example: `@sunxjs/http` Multipart Streaming Upload & Download

Combine [`@sunxjs/http`](/en/web/validation) `limits` (file count, max size, MIME allowlist) with `Storage`'s `scope()` and `maxObjectSize` to stream uploaded `File` payloads straight into storage:

```ts
import { Injectable } from "@sunxjs/core";
import {
  BadRequestError,
  Controller,
  Get,
  NotFoundError,
  Post,
  createSchemaAdapter,
  defineRouteSchemas,
  type RouteContext,
} from "@sunxjs/http";
import { Storage, StorageManager, StorageSizeLimitError } from "@sunxjs/storage";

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
  async upload(ctx: RouteContext<typeof uploadSchema>) {
    const { tenantId } = ctx.params;
    const { file } = ctx.body;
    const ext = file.name.includes(".")
      ? file.name.slice(file.name.lastIndexOf(".")).toLowerCase()
      : "";
    const objectKey = `${crypto.randomUUID()}${ext}`;

    // Sandbox to tenant prefix and stream File.stream() directly into the driver
    const tenantDisk = this.uploads.scope(`tenants/${tenantId}`);
    try {
      const metadata = await tenantDisk.put(objectKey, file.stream(), {
        contentType: file.type || undefined,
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
  async download(ctx: RouteContext<"/tenants/:tenantId/files/:key">) {
    const tenantDisk = this.uploads.scope(`tenants/${ctx.params.tenantId}`);
    const meta = await tenantDisk.stat(ctx.params.key);
    if (!meta) throw new NotFoundError("File not found.");

    const obj = await tenantDisk.getOrThrow(ctx.params.key);
    return new Response(obj.body, {
      headers: {
        "Content-Type": meta.contentType ?? "application/octet-stream",
        "Content-Length": String(meta.size),
        ...(meta.etag ? { ETag: meta.etag } : {}),
      },
    });
  }
}
```

:::tip Cross-Driver Custom Metadata Note

The example above omits `customMetadata` so the exact same controller works across `MemoryStorageDriver`, `LocalStorageDriver`, and `S3StorageDriver`. If a disk exclusively uses `LocalStorageDriver` or `MemoryStorageDriver`, you can also attach `customMetadata: { originalName: file.name }`.

:::

---

## 4. Presigned URLs for Direct Upload & Timed Download

For large media files or high-volume uploads, issue short-lived presigned URLs so clients **`PUT` directly to S3 / R2 / OSS** without burning API server bandwidth or memory:

```ts
import { Injectable } from "@sunxjs/core";
import {
  Controller,
  Get,
  NotFoundError,
  Post,
  createSchemaAdapter,
  defineRouteSchemas,
  type RouteContext,
} from "@sunxjs/http";
import { Storage, StorageManager } from "@sunxjs/storage";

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
  async createUploadUrl(ctx: RouteContext<typeof presignUploadSchema>) {
    const { filename, contentType } = ctx.body;
    const ext = filename.includes(".")
      ? filename.slice(filename.lastIndexOf(".")).toLowerCase()
      : "";
    const key = `direct/${new Date().toISOString().slice(0, 10)}/${crypto.randomUUID()}${ext}`;

    const uploadUrl = await this.uploads.presign(key, {
      method: "PUT",
      expiresInSeconds: 300,
      contentType, // Binds Content-Type into the signature to prevent MIME tampering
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
  async createDownloadUrl(ctx: RouteContext<"/api/uploads/:key/download-url">) {
    const key = `direct/${ctx.params.key}`;
    const meta = await this.uploads.stat(key);
    if (!meta) throw new NotFoundError("Object does not exist.");

    const downloadUrl = await this.uploads.presign(key, {
      method: "GET",
      expiresInSeconds: 120,
      contentDisposition: `attachment; filename="${ctx.params.key}"`,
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

---

## 5. Cursor Pagination & Prefix Folding

Every built-in driver aligns `list()` with S3 `ListObjectsV2` (strict UTF-16 lexicographic ordering, `prefix`, `delimiter`, `limit` defaulting to `1000`, and `cursor`), and the `Storage` facade strips the active namespace prefix automatically:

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

// Option 2: Walk every page automatically with listAll() for archival or cleanup jobs
for await (const obj of storage.listAll({ prefix: "invoices/2026/", limit: 500 })) {
  console.log(obj.key, obj.etag);
}
```

---

## 6. Resource Ownership & Graceful Shutdown

Both `Storage` and `StorageManager` implement `OnApplicationShutdown`, `OnModuleDestroy`, `Disposable`, and standard `AsyncDisposable`. Every close entry point is **idempotent**:

| Creation Pattern | Ownership Rule | Behavior on `close()` |
| --- | --- | --- |
| `createStorage()` (no `driver` passed) | Defaults to `ownsDriver: true` | Closes the internally created `MemoryStorageDriver` |
| `createStorage({ driver })` (external driver) | Defaults to `ownsDriver: false` | Marks `Storage` as `closed` **without** closing the external driver; pass `ownsDriver: true` to hand over lifecycle management |
| `storage.scope("tenants/t1")` (scoped view) | Always `ownsDriver: false` | Closing a child view invalidates **only that view**; closing the root `Storage` immediately closes all child views |
| `StorageManager` disk defined via `StorageOptions` | Owned by the manager | `manager.close()` closes every managed disk (collecting multiple errors into `AggregateError`) |
| `StorageManager` disk passed as a pre-built `Storage` | Externally owned | `manager.close()` leaves external `Storage` instances untouched |

:::warning Post-Close Guard

Calling any method on a closed `Storage`, scoped view, or `StorageManager` (including `manager.disk()`, `manager.default`, or `storage.put()`) immediately throws `StorageClosedError`, preventing stray writes during shutdown drain.

:::

---

## Next Steps

- Build custom storage drivers, add transparent encryption via decorators, attach custom `StorageObserver`s, and review all 8 `StorageError` classes: **[Custom Drivers, Observability & Errors](/en/infra/storage/custom-extensions)**.
- Verify custom drivers with the official contract suite: **[Contract Testing](/en/infra/storage/testing)**.
