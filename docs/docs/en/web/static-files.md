# Static Files

Sunx provides the install-on-demand zero-dependency **`@sunxjs/http-static`** (`serveStatic`) package, which serves static assets and Single-Page Applications directly from disk via **Bun's native `Bun.file()`** (OS `sendfile` zero-copy, zero JS buffer copy) while preserving Sunx's zero-Promise synchronous fast path. You can also return `Bun.file()` directly from controller routes for custom auth-gated downloads.

## 0. Ready-to-Use: `@sunxjs/http-static`

```bash
bun add @sunxjs/http-static
```

```ts
import { HttpModule } from "@sunxjs/http";
import { serveStatic } from "@sunxjs/http-static";

HttpModule.forRoot({
  middleware: [
    serveStatic({
      root: "./public",
      spa: true,          // Falls back to index.html on extensionless SPA routes
      dotfiles: "ignore", // "ignore" (default), "deny" (403), or "allow"
      maxAge: 3600,
    }),
  ],
});
```

`serveStatic()` includes built-in path/backslash traversal guards, symlink-escape blocking (`followSymlinks: false`), lightweight `ETag` / `Last-Modified` `304` negotiation, `HEAD`, and `206` / `416` byte-range responses. For custom controller-gated static delivery, see the manual patterns below.

## 1. Basic Static File Serving (`Bun.file()` + Path Traversal Guard)

Match relative paths with a wildcard route (`@Get("/*")`), normalize them with `node:path`, and enforce a strict directory boundary so `../` segments can never escape your public root:

```ts
import { resolve, sep } from "node:path";
import { Controller, Get, NotFoundError, type HttpContext } from "@sunxjs/http";

const PUBLIC_ROOT = resolve(process.cwd(), "public");

@Controller("/static")
export class StaticFilesController {
  @Get("/*")
  async serve(ctx: HttpContext) {
    const urlPath = new URL(ctx.request.url).pathname;
    const rawRel = urlPath.replace(/^\/static\/?/, "");
    let decoded: string;
    try {
      decoded = decodeURIComponent(rawRel);
    } catch {
      throw new NotFoundError("File not found.");
    }

    // Default index document
    const relPath = decoded === "" ? "index.html" : decoded;

    // Reject null bytes and dotfiles (e.g., .env, .git)
    if (relPath.includes("\0") || relPath.split("/").some((seg) => seg.startsWith("."))) {
      throw new NotFoundError("File not found.");
    }

    // Enforce directory boundary against path traversal
    const fullPath = resolve(PUBLIC_ROOT, relPath);
    if (fullPath !== PUBLIC_ROOT && !fullPath.startsWith(`${PUBLIC_ROOT}${sep}`)) {
      throw new NotFoundError("File not found.");
    }

    const file = Bun.file(fullPath);
    if (!(await file.exists())) {
      throw new NotFoundError("File not found.");
    }

    return new Response(file, {
      headers: {
        "Content-Type": file.type || "application/octet-stream",
        "Cache-Control": "public, max-age=3600",
      },
    });
  }
}
```

:::warning Symlink Caution in Production

`path.resolve()` only resolves lexical `..` and `.` segments; it does not block symlinks pointing outside `PUBLIC_ROOT`. If a directory can contain user-created files or external symlinks, validate with `realpath()` first — or read files through [`@sunxjs/storage`](/en/infra/storage)'s `LocalStorageDriver`, which includes built-in symlink-escape protection.

:::

## 2. Caching & Conditional Requests (`Cache-Control` & `ETag`)

Serve fingerprinted frontend assets (for example, `/assets/app.8f1a2c.js`) with long-lived immutable caching, and serve mutable files like `index.html` with a lightweight `ETag` that returns `304 Not Modified`:

```ts
const stat = await file.stat();
const etagValue = `W/"${stat.size.toString(16)}-${Math.floor(stat.mtimeMs).toString(16)}"`;

if (ctx.headers.get("if-none-match") === etagValue) {
  return new Response(null, {
    status: 304,
    headers: {
      ETag: etagValue,
      "Cache-Control": "public, max-age=0, must-revalidate",
    },
  });
}

return new Response(file, {
  headers: {
    "Content-Type": file.type || "application/octet-stream",
    ETag: etagValue,
    "Cache-Control": relPath.startsWith("assets/")
      ? "public, max-age=31536000, immutable"
      : "public, max-age=0, must-revalidate",
  },
});
```

:::tip Skip `etag()` Middleware on Large Static Files

`@sunxjs/http-etag`'s `etag()` middleware hashes the response body bytes, which is great for small dynamic JSON/HTML responses. For large static files, compute a lightweight `ETag` from `stat.size` and `stat.mtimeMs` to avoid reading the entire file into memory.

:::

## 3. File Downloads & SPA History Fallback

### Force Browser Download (`Content-Disposition`)

When serving exported reports or user downloads, set `Content-Disposition: attachment` and `X-Content-Type-Options: nosniff`:

```ts
return new Response(file, {
  headers: {
    "Content-Type": file.type || "application/octet-stream",
    "Content-Disposition": `attachment; filename="report.pdf"`,
    "X-Content-Type-Options": "nosniff",
  },
});
```

### Single-Page App (SPA) Fallback

When serving a built SPA `dist` directory from the same Bun process, fall back to `dist/index.html` when the requested path does not match a file and has no file extension:

```ts
const hasExtension = /\.[^/]+$/.test(relPath);
if (!(await file.exists()) && !hasExtension) {
  return new Response(Bun.file(resolve(PUBLIC_ROOT, "index.html")), {
    headers: {
      "Content-Type": "text/html; charset=utf-8",
      "Cache-Control": "no-cache",
    },
  });
}
```

## 4. Production Deployment Recommendations

| Use Case | Recommended Approach |
|---|---|
| Public frontend assets (JS / CSS / images / fonts) | Serve directly from a **CDN / Nginx / Cloudflare** to keep bandwidth and I/O off the Bun API process |
| Private user-uploaded files (auth-gated downloads) | Use [`@sunxjs/storage`](/en/infra/storage) (`LocalStorageDriver` or `S3StorageDriver`) to stream responses or issue presigned URLs |
| Internal dashboards, CLI tools, single-container deployments | Serve in-process with the `Bun.file()` controller route above |

## Next Steps

- Handle standard and streaming file uploads: [File Uploads](/en/web/file-upload)
- Learn `@sunxjs/http` routing and response helpers: [Controllers, Routing & Responses](/en/web/controllers-and-routing)
- Tenant-isolated object storage and safe downloads: [Object Storage Production Guide](/en/infra/storage/production-guide)
