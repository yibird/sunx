# File Uploads

`@sunxjs/http` handles file uploads directly on top of Bun's native Web APIs (`FormData`, `File`, `Blob`, and `ReadableStream`) with zero third-party parser dependencies. Choose the upload mode that fits your file sizes and memory budget:

| Mode | Best For | Memory Profile | Key API |
|---|---|---|---|
| **Standard upload (`multipart/form-data`)** | Avatars, images, PDFs, and small/medium files (typically ≤ 20 MB) alongside form fields | Parses `FormData` and exposes `File` objects | `defineRouteSchemas({ body, limits })` |
| **Streaming upload** | Videos, archives, log exports, or high-concurrency low-memory services | Reads `ReadableStream` chunk by chunk without buffering the full payload | `file.stream()` or `ctx.request.body` |

## 1. Standard Upload (`multipart/form-data`)

Declare a `body` schema together with `limits` (`MultipartLimits`). `@sunxjs/http` automatically parses `formData()` and enforces file count, per-file size, and MIME allowlist checks before invoking your handler:

```ts
export interface MultipartLimits {
  /** Maximum allowed size per file in bytes (throws 413 Content Too Large if exceeded). */
  readonly maxFileSize?: number;
  /** Maximum number of files allowed per request (throws 413 Content Too Large if exceeded). */
  readonly maxFiles?: number;
  /** Allowed MIME types (exact or wildcard like "image/*" / "*/*"; throws 415 Unsupported Media Type otherwise). */
  readonly allowedMimeTypes?: readonly string[];
}
```

### Single File & Form Fields Example

```ts
import {
  Controller,
  Post,
  createSchemaAdapter,
  defineRouteSchemas,
  type RouteContext,
} from "@sunxjs/http";

const avatarUploadSchema = defineRouteSchemas({
  body: createSchemaAdapter<{ file: File; alt?: string }>((raw) => {
    const data = raw as Record<string, unknown>;
    const file = data?.file;
    if (!(file instanceof File)) {
      return { issues: [{ path: ["file"], message: "Expected multipart file field 'file'" }] };
    }
    const alt = typeof data.alt === "string" ? data.alt : undefined;
    return { value: { file, alt } };
  }),
  limits: {
    maxFiles: 1,
    maxFileSize: 5 * 1024 * 1024, // 5 MB -> 413 if exceeded
    allowedMimeTypes: ["image/png", "image/jpeg", "image/webp"], // 415 otherwise
  },
});

@Controller("/uploads")
export class UploadController {
  @Post("/avatar", avatarUploadSchema)
  async uploadAvatar(ctx: RouteContext<typeof avatarUploadSchema>) {
    const { file, alt } = ctx.body;
    const ext = file.name.includes(".") ? file.name.slice(file.name.lastIndexOf(".")).toLowerCase() : "";
    const filename = `${crypto.randomUUID()}${ext}`;

    // Write directly using Bun's native API (ensure target directory exists)
    await Bun.write(`./uploads/${filename}`, file);

    return {
      filename,
      originalName: file.name,
      size: file.size,
      contentType: file.type,
      alt,
    };
  }
}
```

:::info Multi-File Fields & Limit Validation

- When a client submits multiple files under the same form key, `ctx.body[field]` collapses them into an array; `limits` checks every `Blob` entry in the `FormData` against `maxFiles`, `maxFileSize`, and `allowedMimeTypes`.
- Invalid `limits` values (such as non-positive `maxFileSize` or `maxFiles`) fail fast at controller decoration time with `HttpDefinitionError`.
- By default, validation consumes `req` directly to avoid cloning. Pass `preserveRawBody: true` in route options only if your handler needs to read the raw body again.

:::

### `application/octet-stream` & `bodyLimit()`

- When a request carries `Content-Type: application/octet-stream` and a `body` schema is declared, `ctx.body` is decoded as a `Uint8Array`.
- You can attach the `bodyLimit({ maxBytes })` middleware globally or per prefix to reject oversized payloads early with `413` based on `Content-Length`:

```ts
import { bodyLimit } from "@sunxjs/http-body-limit";

app.use(bodyLimit({ maxBytes: 10 * 1024 * 1024 }));
```

## 2. Streaming Uploads

For large files, avoid buffering the entire payload into memory (do not call `await req.arrayBuffer()` or attach a `body` schema that triggers eager parsing). Pick the streaming pattern that matches your client protocol:

### Pattern A: Stream the Raw Request Body Directly

**Omit the `body` schema** and read `ctx.request.body` (`ReadableStream<Uint8Array>`) chunk by chunk while counting bytes and streaming to disk or object storage:

```ts
import { Controller, HttpError, HttpStatus, Post, type HttpContext } from "@sunxjs/http";

const MAX_STREAM_BYTES = 100 * 1024 * 1024; // 100 MB

@Controller("/uploads")
export class StreamUploadController {
  @Post("/raw", { timeout: 120_000 })
  async uploadRaw(ctx: HttpContext) {
    const body = ctx.request.body;
    if (!body) {
      throw new HttpError(HttpStatus.BAD_REQUEST, "Request body is required.");
    }

    const filename = `${crypto.randomUUID()}.bin`;
    const file = Bun.file(`./uploads/${filename}`);
    const writer = file.writer();
    const reader = body.getReader();

    let totalBytes = 0;

    // Cancel upstream reading immediately if the client disconnects or the route times out
    const unsubscribe = ctx.onAbort(() => {
      void reader.cancel().catch(() => undefined);
    });

    try {
      while (true) {
        const { done, value } = await reader.read();
        if (done) break;

        totalBytes += value.byteLength;
        if (totalBytes > MAX_STREAM_BYTES) {
          await reader.cancel();
          throw new HttpError(
            HttpStatus.CONTENT_TOO_LARGE,
            `Upload exceeds maximum size of ${MAX_STREAM_BYTES} bytes.`,
          );
        }

        writer.write(value);
      }

      await writer.end();
      return { filename, size: totalBytes };
    } catch (err) {
      await writer.end().catch(() => undefined);
      // Clean up partial file on failure or size limit violation
      await file.delete().catch(() => undefined);
      throw err;
    } finally {
      unsubscribe();
    }
  }
}
```

:::warning Avoid `bodyLimit()` in Front of Streaming Routes

For chunked requests (`Transfer-Encoding: chunked` without `Content-Length`), `bodyLimit()` clones and scans the entire stream before invoking your handler, defeating zero-buffer streaming. Skip `bodyLimit()` on streaming upload routes and enforce byte limits inside your read loop (or via `@sunxjs/storage`'s `maxObjectSize`).

:::

### Pattern B: Forward `File.stream()` from `multipart/form-data` to Object Storage

When the client must send `multipart/form-data` (for example, HTML forms or uploads with metadata fields), validate with `limits` and pass `file.stream()` directly into [`@sunxjs/storage`](/en/infra/storage):

```ts
const metadata = await tenantDisk.put(objectKey, file.stream(), {
  contentType: file.type || undefined,
  customMetadata: { originalName: file.name },
});
```

With `maxObjectSize` configured on `@sunxjs/storage`, the stream is counted chunk by chunk and aborted immediately with `StorageSizeLimitError` if the limit is exceeded. See the [Object Storage Production Guide](/en/infra/storage/production-guide) for a full tenant-scoped upload and download controller.

## 3. Security & Reliability Checklist

- **Never trust client filenames**: generate storage keys with `crypto.randomUUID()` and store the original name as metadata only; never concatenate `file.name` directly into a filesystem path.
- **Validate size, count, and content**: `limits.allowedMimeTypes` checks the declared MIME header; for sensitive uploads, also inspect magic bytes before persisting.
- **Tune timeouts and cancellation**: when global or controller timeouts are enabled, override large upload routes with `{ timeout: 120_000 }` (or `{ timeout: 0 }`) and use `ctx.signal` / `ctx.onAbort()` to cancel writes and remove partial files (see [Request Cancellation](/en/web/cancellation) and [Request Timeouts](/en/web/timeouts)).

## Next Steps

- Serve local assets or frontend build output: [Static Files](/en/web/static-files)
- Dive deeper into schema validation and `defineRouteSchemas`: [Type-Safe Validation](/en/web/validation)
- Production streaming uploads, S3, and atomic local writes: [Object Storage Production Guide](/en/infra/storage/production-guide)
