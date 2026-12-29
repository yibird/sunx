import { afterAll, beforeAll, describe, expect, test } from "bun:test";
import { lstatSync, mkdirSync, mkdtempSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { Module } from "@sunxjs/core";
import {
  Controller,
  Get,
  HttpDefinitionError,
  HttpFactory,
  HttpModule,
  type HttpContext,
} from "@sunxjs/http";
import { serveStatic } from "../index.ts";

function probeSymlinkPermission(type: "file" | "dir" | "junction"): boolean {
  const probeDir = mkdtempSync(join(tmpdir(), "sunx-static-probe-"));
  try {
    const target = join(probeDir, type === "file" ? "target.txt" : "target-dir");
    if (type === "file") {
      writeFileSync(target, "ok");
    } else {
      mkdirSync(target, { recursive: true });
    }
    const linkPath = join(probeDir, "link");
    symlinkSync(target, linkPath, type);
    return lstatSync(linkPath).isSymbolicLink();
  } catch (err) {
    const code = (err as { code?: string }).code;
    if (code === "EPERM" || code === "EACCES") return false;
    throw err;
  } finally {
    rmSync(probeDir, { recursive: true, force: true });
  }
}

const DIR_LINK_TYPE: "dir" | "junction" = process.platform === "win32" ? "junction" : "dir";
const CAN_CREATE_FILE_SYMLINK = probeSymlinkPermission("file");
const CAN_CREATE_DIR_SYMLINK = probeSymlinkPermission(DIR_LINK_TYPE);

let rootDir = "";
let outsideDir = "";

beforeAll(() => {
  rootDir = mkdtempSync(join(tmpdir(), "sunx-static-root-"));
  outsideDir = mkdtempSync(join(tmpdir(), "sunx-static-out-"));
  mkdirSync(join(rootDir, "assets"), { recursive: true });
  mkdirSync(join(rootDir, "docs"), { recursive: true });
  writeFileSync(join(rootDir, "index.html"), "<!doctype html><title>Sunx SPA</title>");
  writeFileSync(join(rootDir, "assets", "app.js"), "console.log('sunx-zero-copy');");
  writeFileSync(join(rootDir, "assets", "range.txt"), "0123456789abcdef");
  writeFileSync(join(rootDir, "docs", "index.html"), "<h1>Docs Index</h1>");
  writeFileSync(join(rootDir, ".env"), "SECRET=1");
  writeFileSync(join(outsideDir, "secret.txt"), "TOP_SECRET");
  if (CAN_CREATE_FILE_SYMLINK) {
    const fileLink = join(rootDir, "leak.txt");
    symlinkSync(join(outsideDir, "secret.txt"), fileLink, "file");
    expect(lstatSync(fileLink).isSymbolicLink()).toBe(true);
  }
  if (CAN_CREATE_DIR_SYMLINK) {
    const dirLink = join(rootDir, "leak-dir");
    symlinkSync(outsideDir, dirLink, DIR_LINK_TYPE);
    expect(lstatSync(dirLink).isSymbolicLink()).toBe(true);
  }
});

afterAll(() => {
  if (rootDir) rmSync(rootDir, { recursive: true, force: true });
  if (outsideDir) rmSync(outsideDir, { recursive: true, force: true });
});

describe("@sunxjs/http-static", () => {
  test("preserves zero-Promise synchronous execution on file hit and fallthrough", async () => {
    const mw = serveStatic({ root: rootDir });
    expect(mw.sync).toBe(true);

    const hitCtx = {
      method: "GET",
      path: "/assets/app.js",
      headers: new Headers(),
    } as unknown as HttpContext;
    const hitOut = mw.handle(hitCtx, (() => new Response("fallback")) as never);
    expect(hitOut instanceof Response).toBe(true);
    expect(hitOut instanceof Promise).toBe(false);
    expect(await (hitOut as Response).text()).toBe("console.log('sunx-zero-copy');");

    const missCtx = {
      method: "GET",
      path: "/api/ping",
      headers: new Headers(),
    } as unknown as HttpContext;
    const missOut = mw.handle(missCtx, (() => new Response("api")) as never);
    expect(missOut instanceof Response).toBe(true);
    expect(missOut instanceof Promise).toBe(false);
    expect(await (missOut as Response).text()).toBe("api");
  });

  test("serves files, directory index, SPA fallback, ETag/304, HEAD, Range 206/416, and blocks traversal/dotfiles/symlinks", async () => {
    @Controller("/api")
    class ApiController {
      @Get("/hello")
      hello() {
        return { ok: true };
      }
    }

    @Module({
      imports: [
        HttpModule.forRoot({
          controllers: [ApiController],
          middleware: [
            serveStatic({
              root: rootDir,
              spa: true,
              dotfiles: "deny",
              maxAge: 3600,
              immutable: true,
            }),
          ],
        }),
      ],
      providers: [ApiController],
    })
    class AppModule {}

    const app = await HttpFactory.create(AppModule);

    // 1. API route takes normal precedence when static misses
    const api = await app.inject({ method: "GET", path: "/api/hello" });
    expect(api.status).toBe(200);
    expect(await api.json()).toEqual({ ok: true });

    // 2. Direct asset + Cache-Control + ETag + 304 conditional
    const js = await app.inject({ method: "GET", path: "/assets/app.js" });
    expect(js.status).toBe(200);
    expect(js.headers.get("cache-control")).toBe("public, max-age=3600, immutable");
    const tag = js.headers.get("etag")!;
    expect(tag).toStartWith('W/"');
    expect(await js.text()).toBe("console.log('sunx-zero-copy');");

    const cached = await app.inject({
      method: "GET",
      path: "/assets/app.js",
      headers: { "if-none-match": tag },
    });
    expect(cached.status).toBe(304);
    expect(await cached.text()).toBe("");

    // 3. HEAD returns Content-Length with empty body
    const head = await app.inject({ method: "HEAD", path: "/assets/range.txt" });
    expect(head.status).toBe(200);
    expect(head.headers.get("content-length")).toBe("16");
    expect(await head.text()).toBe("");

    // 4. Byte Range 206 & invalid Range 416
    const partial = await app.inject({
      method: "GET",
      path: "/assets/range.txt",
      headers: { range: "bytes=4-9" },
    });
    expect(partial.status).toBe(206);
    expect(partial.headers.get("content-range")).toBe("bytes 4-9/16");
    expect(partial.headers.get("content-length")).toBe("6");
    expect(await partial.text()).toBe("456789");

    const suffix = await app.inject({
      method: "GET",
      path: "/assets/range.txt",
      headers: { range: "bytes=-4" },
    });
    expect(suffix.status).toBe(206);
    expect(await suffix.text()).toBe("cdef");

    const badRange = await app.inject({
      method: "GET",
      path: "/assets/range.txt",
      headers: { range: "bytes=99-120" },
    });
    expect(badRange.status).toBe(416);
    expect(badRange.headers.get("content-range")).toBe("bytes */16");

    // 5. Directory index & SPA fallback vs missing asset with extension
    const dirIdx = await app.inject({ method: "GET", path: "/docs" });
    expect(dirIdx.status).toBe(200);
    expect(await dirIdx.text()).toBe("<h1>Docs Index</h1>");

    const spaRoute = await app.inject({ method: "GET", path: "/dashboard/orders/42" });
    expect(spaRoute.status).toBe(200);
    expect(await spaRoute.text()).toContain("Sunx SPA");

    const missingAsset = await app.inject({ method: "GET", path: "/assets/missing.js" });
    expect(missingAsset.status).toBe(404);

    // 6. Security: dotfiles, path traversal, backslash traversal
    const dot = await app.inject({ method: "GET", path: "/.env" });
    expect(dot.status).toBe(403);

    const traversal = await app.inject({ method: "GET", path: "/..%2f..%2fetc/passwd" });
    expect(traversal.status).toBe(404);

    const winTraversal = await app.inject({ method: "GET", path: "/..%5csecret.txt" });
    expect(winTraversal.status).toBe(400);

    await app.close();
  });

  test.skipIf(!CAN_CREATE_DIR_SYMLINK)(
    "blocks intermediate directory symlinks by default and serves them when followSymlinks is true",
    async () => {
      const dirLink = join(rootDir, "leak-dir");
      expect(lstatSync(dirLink).isSymbolicLink()).toBe(true);

      const deniedMw = serveStatic({ root: rootDir, followSymlinks: false });
      const deniedOut = deniedMw.handle(
        { method: "GET", path: "/leak-dir/secret.txt", headers: new Headers() } as HttpContext,
        (() => new Response("miss", { status: 404 })) as never,
      );
      expect((await deniedOut).status).toBe(404);

      const allowedMw = serveStatic({ root: rootDir, followSymlinks: true });
      const allowedOut = allowedMw.handle(
        { method: "GET", path: "/leak-dir/secret.txt", headers: new Headers() } as HttpContext,
        (() => new Response("miss", { status: 404 })) as never,
      );
      const allowedRes = await allowedOut;
      expect(allowedRes.status).toBe(200);
      expect(await allowedRes.text()).toBe("TOP_SECRET");
    },
  );

  test.skipIf(!CAN_CREATE_FILE_SYMLINK)(
    "blocks file symlinks by default and serves them when followSymlinks is true",
    async () => {
      const fileLink = join(rootDir, "leak.txt");
      expect(lstatSync(fileLink).isSymbolicLink()).toBe(true);

      const deniedMw = serveStatic({ root: rootDir, followSymlinks: false });
      const deniedOut = deniedMw.handle(
        { method: "GET", path: "/leak.txt", headers: new Headers() } as HttpContext,
        (() => new Response("miss", { status: 404 })) as never,
      );
      expect((await deniedOut).status).toBe(404);

      const allowedMw = serveStatic({ root: rootDir, followSymlinks: true });
      const allowedOut = allowedMw.handle(
        { method: "GET", path: "/leak.txt", headers: new Headers() } as HttpContext,
        (() => new Response("miss", { status: 404 })) as never,
      );
      const allowedRes = await allowedOut;
      expect(allowedRes.status).toBe(200);
      expect(await allowedRes.text()).toBe("TOP_SECRET");
    },
  );

  test("validates configuration eagerly", () => {
    expect(() => serveStatic({ root: "" })).toThrow(HttpDefinitionError);
    expect(() => serveStatic({ root: rootDir, maxAge: -1 })).toThrow(HttpDefinitionError);
    expect(() => serveStatic({ root: rootDir, unknown: 1 } as never)).toThrow(HttpDefinitionError);
  });
});
