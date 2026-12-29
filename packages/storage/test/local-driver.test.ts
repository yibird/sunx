import { afterEach, describe, expect, test } from "bun:test";
import {
  lstat,
  mkdir,
  mkdtemp,
  readdir,
  realpath,
  rm,
  stat,
  symlink,
  writeFile,
} from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import {
  LocalStorageDriver,
  StorageCapabilityError,
  StorageConfigurationError,
  StorageKeyError,
  StorageNotFoundError,
} from "../index.ts";
import { bytesToStream, streamToBytes, streamToText } from "../src/data.ts";

const tempDirs: string[] = [];

async function makeTempDir(prefix = "sunx-local-test-"): Promise<string> {
  const dir = await mkdtemp(path.join(os.tmpdir(), prefix));
  tempDirs.push(dir);
  return dir;
}

afterEach(async () => {
  for (const dir of tempDirs.splice(0)) {
    await rm(dir, { recursive: true, force: true });
  }
});

describe("LocalStorageDriver", () => {
  test("validates constructor options", () => {
    expect(() => new LocalStorageDriver({ root: "" })).toThrow(StorageConfigurationError);
    expect(() => new LocalStorageDriver({ root: "   " })).toThrow(StorageConfigurationError);
    expect(() => new LocalStorageDriver({ root: "bad\0path" })).toThrow(StorageConfigurationError);
    expect(() => new LocalStorageDriver({ root: "./tmp", name: "  " })).toThrow(
      StorageConfigurationError,
    );
    expect(
      () => new LocalStorageDriver({ root: "./tmp", presign: 123 as unknown as () => string }),
    ).toThrow(StorageConfigurationError);
  });

  test("performs atomic writes, handles empty streams, and cleans up temp files on stream error", async () => {
    const root = await makeTempDir();
    const driver = new LocalStorageDriver({ root, name: "disk-local" });
    expect(driver.name).toBe("disk-local");
    expect(driver.root).toBe(path.resolve(root));

    // 常规写入 + Range 读取
    const meta = await driver.put("docs/readme.txt", "0123456789");
    expect(meta.size).toBe(10);
    expect(meta.contentType).toBe("text/plain; charset=utf-8");
    expect(meta.etag).toBeTruthy();

    const stated = await driver.stat("docs/readme.txt");
    expect(stated?.etag).toBe(meta.etag);
    expect(stated?.size).toBe(10);

    const mid = await driver.get("docs/readme.txt", { range: { start: 3, end: 7 } });
    expect(await streamToText(mid!.body)).toBe("3456");

    const tail = await driver.get("docs/readme.txt", { range: { start: 7 } });
    expect(await streamToText(tail!.body)).toBe("789");

    const emptyRange = await driver.get("docs/readme.txt", { range: { start: 3, end: 3 } });
    expect((await streamToBytes(emptyRange!.body)).byteLength).toBe(0);

    const oobRange = await driver.get("docs/readme.txt", { range: { start: 50 } });
    expect((await streamToBytes(oobRange!.body)).byteLength).toBe(0);

    // 0 字节流落盘
    const emptyStream = new ReadableStream<Uint8Array>({
      start(controller) {
        controller.close();
      },
    });
    const emptyMeta = await driver.put("docs/empty-stream.bin", emptyStream);
    expect(emptyMeta.size).toBe(0);
    expect(
      (await streamToBytes((await driver.get("docs/empty-stream.bin"))!.body)).byteLength,
    ).toBe(0);

    // 流中途出错时：旧文件保持完好，且同目录无残留临时文件
    const failingStream = new ReadableStream<Uint8Array>({
      start(controller) {
        controller.enqueue(new TextEncoder().encode("partial"));
        controller.error(new Error("boom-mid-stream"));
      },
    });
    await expect(driver.put("docs/readme.txt", failingStream)).rejects.toThrow("boom-mid-stream");
    expect(await streamToText((await driver.get("docs/readme.txt"))!.body)).toBe("0123456789");

    const dirEntries = await readdir(path.join(root, "docs"));
    expect(dirEntries.some((name) => name.startsWith(".sunx-tmp-"))).toBe(false);
  });

  test("blocks symbolic link / junction escapes outside root and ignores them during list", async () => {
    const root = await makeTempDir("sunx-root-");
    const outside = await makeTempDir("sunx-outside-");
    await writeFile(path.join(outside, "secret.txt"), "top-secret");

    const baseDriver = new LocalStorageDriver({ root });
    await baseDriver.put("safe/hello.txt", "ok");
    await baseDriver.put("internal-target/inside.txt", "inside");

    // 1. 若当前运行环境允许创建 OS 软链接/junction，优先执行真实文件系统逃逸校验
    const linkType = process.platform === "win32" ? "junction" : "dir";
    const escapeLink = path.join(root, "os-escape");
    let osSymlinkCreated = false;
    try {
      await symlink(outside, escapeLink, linkType);
      osSymlinkCreated = true;
    } catch (error) {
      const code = (error as { code?: string }).code;
      if (code !== "EPERM" && code !== "EACCES") throw error;
    }
    if (osSymlinkCreated) {
      await expect(baseDriver.get("os-escape/secret.txt")).rejects.toBeInstanceOf(StorageKeyError);
      await expect(baseDriver.put("os-escape/pwn.txt", "hacked")).rejects.toBeInstanceOf(
        StorageKeyError,
      );
      await expect(baseDriver.delete("os-escape/secret.txt")).rejects.toBeInstanceOf(
        StorageKeyError,
      );
      const osListed = await baseDriver.list();
      expect(osListed.objects.some((o) => o.key.startsWith("os-escape/"))).toBe(false);
    }

    // 2. 与 OS 权限无关的确定性软链接防护测试（覆盖逃逸目录、悬空软链接、根内合法软链接与 list 过滤）
    const realRoot = await realpath(root);
    const escapePath = path.join(realRoot, "escape");
    const brokenPath = path.join(realRoot, "broken");
    const internalDirLink = path.join(realRoot, "alias-dir");
    const internalFileLink = path.join(realRoot, "alias-file.txt");
    const internalTargetDir = path.join(realRoot, "internal-target");
    const internalTargetFile = path.join(realRoot, "safe", "hello.txt");

    const symlinkDriver = new LocalStorageDriver(
      { root },
      {
        async lstat(p) {
          if (
            p === escapePath ||
            p === brokenPath ||
            p === internalDirLink ||
            p === internalFileLink
          ) {
            return {
              size: 0,
              mtimeMs: 0,
              mtime: new Date(0),
              isSymbolicLink: () => true,
              isDirectory: () => false,
              isFile: () => false,
            };
          }
          return await lstat(p);
        },
        async realpath(p) {
          if (p === escapePath) return outside;
          if (p === brokenPath) {
            throw Object.assign(new Error("ENOENT"), { code: "ENOENT" });
          }
          if (p === internalDirLink) return internalTargetDir;
          if (p === internalFileLink) return internalTargetFile;
          return await realpath(p);
        },
        async readdir(p) {
          const entries = await readdir(p, { withFileTypes: true });
          if (p === realRoot) {
            const makeDirent = (name: string) => ({
              name,
              isSymbolicLink: () => true,
              isDirectory: () => false,
              isFile: () => false,
            });
            return [
              ...entries,
              makeDirent("escape"),
              makeDirent("broken"),
              makeDirent("alias-dir"),
              makeDirent("alias-file.txt"),
            ];
          }
          return entries;
        },
      },
    );

    // 指向根外的软链接在所有操作上均抛出 StorageKeyError
    await expect(symlinkDriver.get("escape/secret.txt")).rejects.toBeInstanceOf(StorageKeyError);
    await expect(symlinkDriver.stat("escape/secret.txt")).rejects.toBeInstanceOf(StorageKeyError);
    await expect(symlinkDriver.exists("escape/secret.txt")).rejects.toBeInstanceOf(StorageKeyError);
    await expect(symlinkDriver.put("escape/pwn.txt", "hacked")).rejects.toBeInstanceOf(
      StorageKeyError,
    );
    await expect(symlinkDriver.delete("escape/secret.txt")).rejects.toBeInstanceOf(StorageKeyError);
    await expect(symlinkDriver.copy("escape/secret.txt", "safe/stolen.txt")).rejects.toBeInstanceOf(
      StorageKeyError,
    );
    await expect(symlinkDriver.copy("safe/hello.txt", "escape/pwn.txt")).rejects.toBeInstanceOf(
      StorageKeyError,
    );

    // 悬空软链接同样被拒绝
    await expect(symlinkDriver.put("broken/file.txt", "nope")).rejects.toBeInstanceOf(
      StorageKeyError,
    );
    await expect(symlinkDriver.get("broken/file.txt")).rejects.toBeInstanceOf(StorageKeyError);

    // 指向根内的合法软链接可读，且 list 仅暴露根内文件、跳过逃逸与悬空软链接
    expect(await streamToText((await symlinkDriver.get("alias-file.txt"))!.body)).toBe("ok");
    const listed = await symlinkDriver.list();
    const listedKeys = listed.objects.map((o) => o.key);
    expect(listedKeys).toContain("safe/hello.txt");
    expect(listedKeys).toContain("alias-file.txt");
    expect(listedKeys).toContain("alias-dir/inside.txt");
    expect(listedKeys.some((k) => k.startsWith("escape") || k.startsWith("broken"))).toBe(false);

    // 通过目录前缀列举软链接：根内目录软链接返回子对象，逃逸/悬空/指向文件的软链接静默返回空
    expect((await symlinkDriver.list({ prefix: "alias-dir/" })).objects.map((o) => o.key)).toEqual([
      "alias-dir/inside.txt",
    ]);
    expect((await symlinkDriver.list({ prefix: "escape/" })).objects).toEqual([]);
    expect((await symlinkDriver.list({ prefix: "broken/" })).objects).toEqual([]);
    expect((await symlinkDriver.list({ prefix: "alias-file.txt/" })).objects).toEqual([]);
    const delimitedSymlink = await symlinkDriver.list({ delimiter: "/" });
    expect(delimitedSymlink.prefixes).toContain("alias-dir/");
    expect(delimitedSymlink.prefixes).not.toContain("escape/");
    expect(delimitedSymlink.objects.map((o) => o.key)).toContain("alias-file.txt");

    // 外部文件完好无损
    expect(await Bun.file(path.join(outside, "secret.txt")).text()).toBe("top-secret");
  });

  test("supports cleanupEmptyDirs, directory edge cases, copy, deleteMany, list pruning, and presign", async () => {
    const parentTemp = await makeTempDir();
    const missingRoot = path.join(parentTemp, "not-created-yet");

    // 根目录尚未创建时：读/列举返回空而非报错
    const driver = new LocalStorageDriver({ root: missingRoot, cleanupEmptyDirs: true });
    expect(await driver.get("a.txt")).toBeUndefined();
    expect(await driver.stat("a.txt")).toBeUndefined();
    expect(await driver.exists("a.txt")).toBe(false);
    expect(await driver.delete("a.txt")).toBe(false);
    expect((await driver.list()).objects).toEqual([]);

    // 写入自动创建根目录及深层子目录
    await driver.put("a/b/c/file.txt", bytesToStream(new TextEncoder().encode("nested")));
    // 把目录名当对象读取或删除应安全返回 undefined / false
    expect(await driver.stat("a/b")).toBeUndefined();
    expect(await driver.get("a/b")).toBeUndefined();
    expect(await driver.delete("a/b")).toBe(false);

    // 删除文件后向上清理空目录，但保留 root 本身
    expect(await driver.delete("a/b/c/file.txt")).toBe(true);
    await expect(stat(path.join(missingRoot, "a"))).rejects.toThrow();
    expect((await stat(missingRoot)).isDirectory()).toBe(true);

    // 非空目录与空目录在 list(delimiter: "/") 中表现符合 S3 语义（空目录不出现在 prefixes）
    await mkdir(path.join(missingRoot, "empty-dir"), { recursive: true });
    await writeFile(path.join(missingRoot, ".sunx-tmp-ignored"), "tmp");
    await driver.put("alpha/1.txt", "1");
    await driver.put("alpha/2.txt", "2");
    await driver.put("beta/3.txt", "3");
    await driver.put("root.txt", "r");

    const top = await driver.list({ delimiter: "/" });
    expect(top.objects.map((o) => o.key)).toEqual(["root.txt"]);
    expect(top.prefixes).toEqual(["alpha/", "beta/"]);

    const onlyAlpha = await driver.list({ prefix: "alpha/" });
    expect(onlyAlpha.objects.map((o) => o.key)).toEqual(["alpha/1.txt", "alpha/2.txt"]);

    // copy（含自复制与缺失源）
    const copied = await driver.copy("root.txt", "copied/root-copy.txt", {
      contentType: "text/markdown",
    });
    expect(copied.key).toBe("copied/root-copy.txt");
    expect(copied.contentType).toBe("text/markdown");
    expect(await streamToText((await driver.get("copied/root-copy.txt"))!.body)).toBe("r");

    // 复制到自身安全不损坏
    await driver.copy("root.txt", "root.txt");
    expect(await streamToText((await driver.get("root.txt"))!.body)).toBe("r");

    await expect(driver.copy("nope.txt", "dest.txt")).rejects.toBeInstanceOf(StorageNotFoundError);
    await expect(driver.copy("alpha", "dest.txt")).rejects.toBeInstanceOf(StorageNotFoundError);

    // deleteMany
    expect(await driver.deleteMany(["alpha/1.txt", "alpha/2.txt", "missing.txt"])).toBe(2);

    // presign 未配置抛 StorageCapabilityError，配置后返回自定义签名 URL
    expect(() => driver.presign("root.txt")).toThrow(StorageCapabilityError);
    const signed = new LocalStorageDriver({
      root: missingRoot,
      presign: (key, opts) => `https://cdn.example.com/${key}?ttl=${opts?.expiresInSeconds ?? 900}`,
    });
    expect(await signed.presign("root.txt", { expiresInSeconds: 120 })).toBe(
      "https://cdn.example.com/root.txt?ttl=120",
    );

    // ensureRoot: false 且根目录不存在时写入应报错
    const strictDriver = new LocalStorageDriver({
      root: path.join(parentTemp, "never-created"),
      ensureRoot: false,
    });
    await expect(strictDriver.put("a.txt", "hello")).rejects.toThrow();
    expect(await driver.deleteMany([])).toBe(0);
  });

  test("caches realpath(root) and avoids realpath/stat on regular path segments", async () => {
    const parentTemp = await makeTempDir();
    const root = path.join(parentTemp, "lazy-root");
    const realpathCalls: string[] = [];
    const lstatCalls: string[] = [];
    const statCalls: string[] = [];

    const driver = new LocalStorageDriver(
      { root },
      {
        async realpath(p) {
          realpathCalls.push(p);
          return await realpath(p);
        },
        async lstat(p) {
          lstatCalls.push(p);
          return await lstat(p);
        },
        async stat(p) {
          statCalls.push(p);
          return await stat(p);
        },
      },
    );

    // 根目录尚未创建时不缓存失败结果；待首次写入创建后再缓存 realpath(root)
    expect(await driver.get("a/b/c/d/e.txt")).toBeUndefined();
    expect(realpathCalls.length).toBe(1);

    await driver.put("a/b/c/d/e.txt", "hello-deep");
    realpathCalls.length = 0;
    lstatCalls.length = 0;
    statCalls.length = 0;

    // 5 段常规路径：0 次 realpath、0 次额外 stat，仅 5 次逐段 lstat
    const stated = await driver.stat("a/b/c/d/e.txt");
    expect(stated?.size).toBe(10);
    expect(realpathCalls.length).toBe(0);
    expect(statCalls.length).toBe(0);
    expect(lstatCalls.length).toBe(5);

    // 后续 get / exists / overwrite put / copy 到已存在目录均无需调用 realpath
    expect(await streamToText((await driver.get("a/b/c/d/e.txt"))!.body)).toBe("hello-deep");
    expect(await driver.exists("a/b/c/d/e.txt")).toBe(true);
    await driver.put("a/b/c/d/e.txt", "updated-deep");
    await driver.copy("a/b/c/d/e.txt", "a/b/c/d/f.txt");
    expect(realpathCalls.length).toBe(0);
    expect(statCalls.length).toBe(0);
  });

  test("sorts directory traversal lexicographically and early-stops list({ limit, cursor, delimiter })", async () => {
    const root = await makeTempDir();
    const readdirCalls: string[] = [];
    const statCalls: string[] = [];

    const driver = new LocalStorageDriver(
      { root },
      {
        async readdir(p) {
          readdirCalls.push(p);
          return await readdir(p, { withFileTypes: true });
        },
        async stat(p) {
          statCalls.push(p);
          return await stat(p);
        },
      },
    );

    // 构造边界字典序（'-' < '.' < '/' < '0'）与多个目录、嵌套空目录、深层有文件目录
    await driver.put("a-1.txt", "1");
    await driver.put("a.txt", "2");
    await driver.put("a/inside.txt", "3");
    await driver.put("a0.txt", "4");
    await mkdir(path.join(root, "empty", "nested"), { recursive: true });
    await driver.put("deep/sub/only.txt", "deep");
    for (let i = 1; i <= 8; i++) {
      const dir = `d0${i}`;
      await driver.put(`${dir}/1.txt`, "x");
      await driver.put(`${dir}/2.txt`, "y");
    }

    // 1. limit: 2 达标即早停：绝不遍历 d01..d08 或 deep
    readdirCalls.length = 0;
    statCalls.length = 0;
    const firstPage = await driver.list({ limit: 2 });
    expect(firstPage.objects.map((o) => o.key)).toEqual(["a-1.txt", "a.txt"]);
    expect(firstPage.truncated).toBe(true);
    expect(firstPage.cursor).toBeTruthy();
    expect(
      readdirCalls.some((p) => p.includes("d01") || p.includes("d08") || p.includes("deep")),
    ).toBe(false);
    expect(statCalls.length).toBeLessThanOrEqual(3);

    // 2. 完整分页顺序必须与严格字典序完全一致
    const allKeys: string[] = [];
    let cursor: string | undefined;
    while (true) {
      const page = await driver.list({ limit: 3, cursor });
      for (const obj of page.objects) allKeys.push(obj.key);
      if (!page.truncated) break;
      cursor = page.cursor;
    }
    const expectedAll = [
      "a-1.txt",
      "a.txt",
      "a/inside.txt",
      "a0.txt",
      "d01/1.txt",
      "d01/2.txt",
      "d02/1.txt",
      "d02/2.txt",
      "d03/1.txt",
      "d03/2.txt",
      "d04/1.txt",
      "d04/2.txt",
      "d05/1.txt",
      "d05/2.txt",
      "d06/1.txt",
      "d06/2.txt",
      "d07/1.txt",
      "d07/2.txt",
      "d08/1.txt",
      "d08/2.txt",
      "deep/sub/only.txt",
    ];
    expect(allKeys).toEqual(expectedAll);

    // 3. 游标剪枝：从 d06/2.txt 之后续页，跳过 a 与 d01..d05 目录的 readdir
    const pageBeforeD07 = await driver.list({ limit: 16 });
    expect(pageBeforeD07.objects[pageBeforeD07.objects.length - 1]?.key).toBe("d06/2.txt");
    readdirCalls.length = 0;
    statCalls.length = 0;
    const afterD06 = await driver.list({ limit: 2, cursor: pageBeforeD07.cursor });
    expect(afterD06.objects.map((o) => o.key)).toEqual(["d07/1.txt", "d07/2.txt"]);
    expect(afterD06.truncated).toBe(true);
    expect(readdirCalls.some((p) => p.includes("d01") || p.includes("d05"))).toBe(false);

    // 4. delimiter: "/" 折叠目录并早停，跳过空目录 empty/，识别嵌套深目录 deep/
    statCalls.length = 0;
    const delimPage1 = await driver.list({ delimiter: "/", limit: 4 });
    expect(delimPage1.objects.map((o) => o.key)).toEqual(["a-1.txt", "a.txt", "a0.txt"]);
    expect(delimPage1.prefixes).toEqual(["a/"]);
    expect(delimPage1.truncated).toBe(true);

    const delimRest: string[] = [...delimPage1.prefixes];
    let dCursor = delimPage1.cursor;
    while (dCursor) {
      const p = await driver.list({ delimiter: "/", limit: 4, cursor: dCursor });
      delimRest.push(...p.prefixes);
      dCursor = p.truncated ? p.cursor : undefined;
    }
    expect(delimRest).toEqual([
      "a/",
      "d01/",
      "d02/",
      "d03/",
      "d04/",
      "d05/",
      "d06/",
      "d07/",
      "d08/",
      "deep/",
    ]);

    // 5. 自定义非 "/" 分隔符（如 "-"）与前缀目录直达/空结果边界
    await driver.put("tag-alpha.txt", "1");
    await driver.put("tag-beta.txt", "2");
    const customDelim = await driver.list({ prefix: "tag", delimiter: "-" });
    expect(customDelim.prefixes).toEqual(["tag-"]);
    expect(customDelim.objects).toEqual([]);

    readdirCalls.length = 0;
    const directPrefix = await driver.list({ prefix: "d03/" });
    expect(directPrefix.objects.map((o) => o.key)).toEqual(["d03/1.txt", "d03/2.txt"]);
    expect(readdirCalls.length).toBe(1);

    expect((await driver.list({ prefix: "nonexistent/" })).objects).toEqual([]);
    expect((await driver.list({ prefix: "a.txt/" })).objects).toEqual([]);
  });

  test("persists customMetadata and non-default contentType in isolated metadata store and honors maxKeyLength", async () => {
    const root = await makeTempDir();
    const driver = new LocalStorageDriver({ root, maxKeyLength: 2048 });
    const putMeta = await driver.put("assets/logo.bin", "bytes", {
      contentType: "image/svg+xml",
      customMetadata: { author: "ada", version: "2" },
    });
    expect(putMeta.contentType).toBe("image/svg+xml");
    expect(putMeta.customMetadata).toEqual({ author: "ada", version: "2" });

    // stat / get read sidecar back, list excludes .meta.json sidecar
    const statMeta = await driver.stat("assets/logo.bin");
    expect(statMeta?.contentType).toBe("image/svg+xml");
    expect(statMeta?.customMetadata).toEqual({ author: "ada", version: "2" });
    const got = await driver.get("assets/logo.bin");
    expect(got?.metadata.contentType).toBe("image/svg+xml");
    expect(got?.metadata.customMetadata).toEqual({ author: "ada", version: "2" });
    expect(await streamToText(got!.body)).toBe("bytes");

    const listed = await driver.list({ prefix: "assets/" });
    expect(listed.objects.map((o) => o.key)).toEqual(["assets/logo.bin"]);

    // copy preserves sidecar metadata; override replaces it
    const copied = await driver.copy("assets/logo.bin", "assets/copy.bin");
    expect(copied.contentType).toBe("image/svg+xml");
    expect(copied.customMetadata).toEqual({ author: "ada", version: "2" });
    const copiedOverride = await driver.copy("assets/logo.bin", "assets/override.bin", {
      contentType: "application/octet-stream",
      customMetadata: { copied: "yes" },
    });
    expect(copiedOverride.contentType).toBe("application/octet-stream");
    expect(copiedOverride.customMetadata).toEqual({ copied: "yes" });

    // Overwriting without metadata removes stale sidecar
    await driver.put("assets/logo.bin", "plain");
    const afterOverwrite = await driver.stat("assets/logo.bin");
    expect(afterOverwrite?.customMetadata).toBeUndefined();
    expect(afterOverwrite?.contentType).toBe("application/octet-stream");

    // delete removes isolated metadata without creating or touching sibling .meta.json files
    expect(await driver.delete("assets/copy.bin")).toBe(true);
    expect(await Bun.file(path.join(root, "assets", "copy.bin.meta.json")).exists()).toBe(false);
    expect(await driver.stat("assets/copy.bin")).toBeUndefined();

    // Custom maxKeyLength > 1024 accepted without hitting hardcoded 1024 limit (use fake fs to avoid OS MAX_PATH limits)
    const deepName = Array.from({ length: 12 }, (_, i) => `seg${i}_${"a".repeat(95)}`).join("/");
    const enoent = () => Object.assign(new Error("ENOENT"), { code: "ENOENT" });
    const wideKeyDriver = new LocalStorageDriver(
      { root, maxKeyLength: 2048 },
      {
        async realpath(p) {
          return p;
        },
        async lstat() {
          throw enoent();
        },
      },
    );
    const defaultKeyDriver = new LocalStorageDriver({ root });
    expect(await wideKeyDriver.exists(deepName)).toBe(false);
    await expect(defaultKeyDriver.exists(deepName)).rejects.toBeInstanceOf(StorageKeyError);
  });

  test("C01: isolates internal metadata so legitimate *.meta.json objects are never hidden, overwritten, or deleted", async () => {
    const root = await makeTempDir();
    const driver = new LocalStorageDriver({ root });

    const businessPayload = JSON.stringify({
      orderId: "ord-1",
      contentType: "application/x-fake-business",
      customMetadata: { fromBusiness: "true" },
    });
    await driver.put("orders.meta.json", businessPayload);
    await driver.put("nested/orders.meta.json", businessPayload);

    // 1. Writing sibling "orders" with metadata must NOT overwrite "orders.meta.json"
    await driver.put("orders", "binary-order-data", {
      contentType: "application/x-orders",
      customMetadata: { owner: "billing" },
    });
    await driver.put("nested/orders", "nested-order-data", {
      contentType: "application/x-orders",
      customMetadata: { owner: "billing" },
    });

    expect(await streamToText((await driver.get("orders.meta.json"))!.body)).toBe(businessPayload);
    expect(await streamToText((await driver.get("nested/orders.meta.json"))!.body)).toBe(
      businessPayload,
    );
    expect((await driver.stat("orders"))?.contentType).toBe("application/x-orders");
    expect((await driver.stat("orders"))?.customMetadata).toEqual({ owner: "billing" });

    // 2. list() must expose legitimate *.meta.json objects and hide internal metadata store
    const rootListed = await driver.list();
    expect(rootListed.objects.map((o) => o.key)).toEqual([
      "nested/orders",
      "nested/orders.meta.json",
      "orders",
      "orders.meta.json",
    ]);
    const delimListed = await driver.list({ delimiter: "/" });
    expect(delimListed.objects.map((o) => o.key)).toEqual(["orders", "orders.meta.json"]);
    expect(delimListed.prefixes).toEqual(["nested/"]);

    // 3. Overwriting "orders" without metadata must NOT delete "orders.meta.json"
    await driver.put("orders", "plain-order-data");
    expect((await driver.stat("orders"))?.customMetadata).toBeUndefined();
    expect((await driver.stat("orders"))?.contentType).toBeUndefined();
    expect(await driver.exists("orders.meta.json")).toBe(true);
    expect(await streamToText((await driver.get("orders.meta.json"))!.body)).toBe(businessPayload);

    // 4. Deleting "orders" must NOT delete "orders.meta.json"
    expect(await driver.delete("orders")).toBe(true);
    expect(await driver.exists("orders.meta.json")).toBe(true);
    expect(await streamToText((await driver.get("orders.meta.json"))!.body)).toBe(businessPayload);

    // 5. Historical ambiguous <key>.meta.json on disk is never misread or deleted
    await writeFile(path.join(root, "legacy.bin"), "legacy-bytes");
    await writeFile(
      path.join(root, "legacy.bin.meta.json"),
      JSON.stringify({ contentType: "text/csv", customMetadata: { legacy: "1" } }),
    );
    const legacyStat = await driver.stat("legacy.bin");
    expect(legacyStat?.contentType).toBe("application/octet-stream");
    expect(legacyStat?.customMetadata).toBeUndefined();
    expect(await driver.delete("legacy.bin")).toBe(true);
    expect(await Bun.file(path.join(root, "legacy.bin.meta.json")).exists()).toBe(true);

    // 6. Keys colliding with internal .sunx-meta directory are rejected by default,
    //    while configuring an external metadataDir keeps root completely clean
    await expect(driver.put(".sunx-meta/hack.json", "{}")).rejects.toBeInstanceOf(StorageKeyError);

    const extRoot = await makeTempDir("sunx-ext-root-");
    const extMetaDir = await makeTempDir("sunx-ext-meta-");
    expect(() => new LocalStorageDriver({ root: extRoot, metadataDir: extRoot })).toThrow(
      StorageConfigurationError,
    );
    const extDriver = new LocalStorageDriver({ root: extRoot, metadataDir: extMetaDir });
    await extDriver.put("orders", "payload", {
      contentType: "application/x-custom",
      customMetadata: { k: "v" },
    });
    expect((await extDriver.stat("orders"))?.customMetadata).toEqual({ k: "v" });
    expect(await Bun.file(path.join(extRoot, ".sunx-meta")).exists()).toBe(false);
    const extRootEntries = await readdir(extRoot);
    expect(extRootEntries).toEqual(["orders"]);
  });

  test("serializes concurrent mutations on the same key while keeping different keys parallel and metadata shards race-free", async () => {
    const root = await makeTempDir();
    const driver = new LocalStorageDriver({ root });

    // 1. 30 rounds of concurrent same-key put() with paired body rev & customMetadata.rev:
    //    must never throw EPERM:rename and final body + metadata must always match the same rev.
    const payloadA = JSON.stringify({ rev: "A", data: "x".repeat(4096) });
    const payloadB = JSON.stringify({ rev: "B", data: "y".repeat(4096) });
    for (let round = 0; round < 30; round++) {
      const [r1, r2] = await Promise.all([
        driver.put("reports/daily.json", payloadA, {
          contentType: "application/json",
          customMetadata: { rev: "A", round: String(round) },
        }),
        driver.put("reports/daily.json", payloadB, {
          contentType: "application/json",
          customMetadata: { rev: "B", round: String(round) },
        }),
      ]);
      expect(r1.customMetadata?.rev).toBe("A");
      expect(r2.customMetadata?.rev).toBe("B");

      const got = await driver.get("reports/daily.json");
      expect(got).toBeDefined();
      const parsed = JSON.parse(await streamToText(got!.body)) as { rev: string };
      expect(got!.metadata.customMetadata?.rev).toBe(parsed.rev);
      expect(got!.metadata.customMetadata?.round).toBe(String(round));
    }

    // 2. Concurrent streaming put failure must release the per-key lock so queued writes succeed.
    let releaseFirstChunk!: () => void;
    const firstChunkGate = new Promise<void>((resolve) => {
      releaseFirstChunk = resolve;
    });
    let firstStreamStarted!: () => void;
    const firstStreamStartedPromise = new Promise<void>((resolve) => {
      firstStreamStarted = resolve;
    });
    const failingStream = new ReadableStream<Uint8Array>({
      async start(controller) {
        firstStreamStarted();
        controller.enqueue(new TextEncoder().encode("partial"));
        await firstChunkGate;
        controller.error(new Error("stream-abort"));
      },
    });
    const pFail = driver.put("stream/key.txt", failingStream, {
      customMetadata: { rev: "bad" },
    });
    await firstStreamStartedPromise;
    const pFollowup = driver.put("stream/key.txt", "recovered", {
      customMetadata: { rev: "ok" },
    });
    releaseFirstChunk();
    await expect(pFail).rejects.toThrow("stream-abort");
    const okMeta = await pFollowup;
    expect(okMeta.customMetadata?.rev).toBe("ok");
    const recovered = await driver.get("stream/key.txt");
    expect(await streamToText(recovered!.body)).toBe("recovered");
    expect(recovered!.metadata.customMetadata?.rev).toBe("ok");

    // 3. Different keys run in parallel (holding key-a stream open must not block key-b put).
    let unblockKeyA!: () => void;
    const keyAGate = new Promise<void>((resolve) => {
      unblockKeyA = resolve;
    });
    let keyAStarted!: () => void;
    const keyAStartedPromise = new Promise<void>((resolve) => {
      keyAStarted = resolve;
    });
    const slowStream = new ReadableStream<Uint8Array>({
      async start(controller) {
        keyAStarted();
        await keyAGate;
        controller.enqueue(new TextEncoder().encode("from-a"));
        controller.close();
      },
    });
    const pKeyA = driver.put("parallel/key-a.txt", slowStream);
    await keyAStartedPromise;
    const keyBMeta = await driver.put("parallel/key-b.txt", "from-b");
    expect(keyBMeta.size).toBe(6);
    unblockKeyA();
    await pKeyA;

    // 4. Concurrent copy -> dest and put/delete on the same dest serialize cleanly,
    //    and concurrent metadata deletes/writes on keys sharing a shard bucket never race.
    await driver.put("src/base.json", JSON.stringify({ rev: "SRC" }), {
      customMetadata: { rev: "SRC" },
    });
    await Promise.all([
      driver.copy("src/base.json", "dst/target.json"),
      driver.put("dst/target.json", JSON.stringify({ rev: "PUT" }), {
        customMetadata: { rev: "PUT" },
      }),
    ]);
    const dstGot = await driver.get("dst/target.json");
    expect(dstGot).toBeDefined();
    const dstParsed = JSON.parse(await streamToText(dstGot!.body)) as { rev: string };
    expect(dstGot!.metadata.customMetadata?.rev).toBe(dstParsed.rev);

    // Find two distinct keys that hash into the exact same 2-hex-char metadata shard directory.
    const shardOf = (k: string) =>
      new Bun.CryptoHasher("sha256").update(k).digest("hex").slice(0, 2);
    const key1 = "shard-race/key-0";
    const targetShard = shardOf(key1);
    let key2 = "";
    for (let i = 1; i < 10_000; i++) {
      const candidate = `shard-race/key-${i}`;
      if (shardOf(candidate) === targetShard) {
        key2 = candidate;
        break;
      }
    }
    expect(key2).not.toBe("");

    for (let i = 0; i < 20; i++) {
      await driver.put(key1, "v1", { customMetadata: { tag: "1" } });
      await Promise.all([
        driver.put(key1, "v1-plain"), // deletes metadata file for key1
        driver.put(key2, `v2-${i}`, { customMetadata: { tag: String(i) } }), // writes metadata in same shard
      ]);
      const meta2 = await driver.stat(key2);
      expect(meta2?.customMetadata?.tag).toBe(String(i));
      await Promise.all([driver.delete(key1), driver.delete(key2)]);
    }

    const reportEntries = await readdir(path.join(root, "reports"));
    expect(reportEntries.some((f) => f.startsWith(".sunx-tmp-"))).toBe(false);
  });

  test("C01 review: filters internal metadataDir on prefix/subtree/paginated list, partitions shared external metadataDir by realRoot, verifies physical deletion & migration", async () => {
    const { metadataFilePath } = await import("../src/drivers/local/paths.ts");

    // 1. Default .sunx-meta: prefix/subtree list + physical metadata deletion + legacy migration flow
    const root = await makeTempDir("sunx-meta-prefix-");
    const driver = new LocalStorageDriver({ root });
    await driver.put("orders", "payload-v1", {
      contentType: "application/x-orders",
      customMetadata: { rev: "1" },
    });
    const realRoot = await realpath(root);
    const metaPath = metadataFilePath(path.join(realRoot, ".sunx-meta"), "orders");
    const shard = path.basename(path.dirname(metaPath));
    expect(await Bun.file(metaPath).exists()).toBe(true);

    // Prefix & subtree & delimited list targeting .sunx-meta must return empty (consistent with prefix-less list)
    expect((await driver.list({ prefix: ".sunx-meta/" })).objects).toEqual([]);
    expect((await driver.list({ prefix: `.sunx-meta/${shard}/` })).objects).toEqual([]);
    expect((await driver.list({ prefix: ".sunx-meta", delimiter: "/" })).prefixes).toEqual([]);
    expect((await driver.list({ prefix: ".sunx-meta", delimiter: "/" })).objects).toEqual([]);

    // Overwriting without metadata must physically remove the isolated <sha256>.json file
    await driver.put("orders", "payload-plain");
    expect(await Bun.file(metaPath).exists()).toBe(false);

    // Re-writing with metadata recreates it; delete() must physically remove it too
    await driver.put("orders", "payload-v2", { customMetadata: { rev: "2" } });
    expect(await Bun.file(metaPath).exists()).toBe(true);
    expect(await driver.delete("orders")).toBe(true);
    expect(await Bun.file(metaPath).exists()).toBe(false);

    // Documented legacy migration compatibility flow:
    // pre-existing legacy file + <key>.meta.json -> ignored on read -> re-put migrates to isolated store
    // -> manual deletion of legacy <key>.meta.json leaves migrated object + metadata intact
    await writeFile(path.join(root, "legacy-doc.bin"), "legacy-content");
    const legacySidecar = path.join(root, "legacy-doc.bin.meta.json");
    await writeFile(
      legacySidecar,
      JSON.stringify({ contentType: "application/x-legacy", customMetadata: { migrated: "no" } }),
    );
    expect((await driver.stat("legacy-doc.bin"))?.customMetadata).toBeUndefined();
    const rawLegacy = JSON.parse(await Bun.file(legacySidecar).text()) as {
      contentType: string;
      customMetadata: Record<string, string>;
    };
    await driver.put("legacy-doc.bin", "legacy-content", {
      contentType: rawLegacy.contentType,
      customMetadata: rawLegacy.customMetadata,
    });
    await rm(legacySidecar);
    const migratedStat = await driver.stat("legacy-doc.bin");
    expect(migratedStat?.contentType).toBe("application/x-legacy");
    expect(migratedStat?.customMetadata).toEqual({ migrated: "no" });
    expect(await streamToText((await driver.get("legacy-doc.bin"))!.body)).toBe("legacy-content");

    // 2. Custom in-root metadataDir: filtered on prefix, subtree prefix, and paginated list
    const inRoot = await makeTempDir("sunx-inroot-meta-");
    const customInRootMeta = path.join(inRoot, "internal", "meta");
    const inRootDriver = new LocalStorageDriver({ root: inRoot, metadataDir: customInRootMeta });
    await inRootDriver.put("internal/a.txt", "a", { customMetadata: { k: "a" } });
    await inRootDriver.put("internal/z.txt", "z", { customMetadata: { k: "z" } });
    expect((await inRootDriver.list({ prefix: "internal/meta/" })).objects).toEqual([]);
    const inRootMetaPath = metadataFilePath(
      path.join(await realpath(inRoot), "internal", "meta"),
      "internal/a.txt",
    );
    const inRootShard = path.basename(path.dirname(inRootMetaPath));
    expect((await inRootDriver.list({ prefix: `internal/meta/${inRootShard}/` })).objects).toEqual(
      [],
    );
    // Paginated listing under "internal/" must only return a.txt and z.txt (skipping internal/meta/)
    const p1 = await inRootDriver.list({ prefix: "internal/", limit: 1 });
    expect(p1.objects.map((o) => o.key)).toEqual(["internal/a.txt"]);
    expect(p1.truncated).toBe(true);
    const p2 = await inRootDriver.list({ prefix: "internal/", limit: 1, cursor: p1.cursor });
    expect(p2.objects.map((o) => o.key)).toEqual(["internal/z.txt"]);
    expect(p2.truncated).toBe(false);

    // 3. Two distinct roots sharing one external metadataDir: same key isolated by realRoot hash
    const sharedMeta = await makeTempDir("sunx-shared-ext-meta-");
    const rootA = await makeTempDir("sunx-shared-root-a-");
    const rootB = await makeTempDir("sunx-shared-root-b-");
    const driverA = new LocalStorageDriver({ root: rootA, metadataDir: sharedMeta });
    const driverB = new LocalStorageDriver({ root: rootB, metadataDir: sharedMeta });

    await driverA.put("orders", "from-A", {
      contentType: "application/x-a",
      customMetadata: { tenant: "A" },
    });
    await driverB.put("orders", "from-B", {
      contentType: "application/x-b",
      customMetadata: { tenant: "B" },
    });

    expect((await driverA.stat("orders"))?.contentType).toBe("application/x-a");
    expect((await driverA.stat("orders"))?.customMetadata).toEqual({ tenant: "A" });
    expect((await driverB.stat("orders"))?.contentType).toBe("application/x-b");
    expect((await driverB.stat("orders"))?.customMetadata).toEqual({ tenant: "B" });

    // Deleting or overwriting in A must NOT affect B's metadata
    await driverA.delete("orders");
    expect(await driverA.stat("orders")).toBeUndefined();
    expect((await driverB.stat("orders"))?.contentType).toBe("application/x-b");
    expect((await driverB.stat("orders"))?.customMetadata).toEqual({ tenant: "B" });

    // 4. Realpath boundary validation: symlinked metadataDir resolving to equal/contain root must throw
    const aliasBase = await makeTempDir("sunx-alias-meta-");
    const realAliasBase = await realpath(aliasBase);
    const aliasDriver = new LocalStorageDriver(
      { root: path.join(aliasBase, "sub"), metadataDir: path.join(aliasBase, "meta-link") },
      {
        async realpath(p) {
          if (p === path.resolve(aliasBase, "meta-link")) {
            return realAliasBase; // resolves to parent of root!
          }
          return await realpath(p);
        },
      },
    );
    await expect(aliasDriver.put("x.txt", "hi")).rejects.toBeInstanceOf(StorageConfigurationError);

    // 5. Partial failure boundary: if #writeMetadata fails after body rename succeeds,
    //    put() propagates the error, cleans up temp files, and releases the per-key lock for recovery.
    const metaFailRoot = await makeTempDir("sunx-meta-fail-");
    const blockingMetaFile = path.join(metaFailRoot, ".sunx-meta");
    await writeFile(blockingMetaFile, "not-a-directory");
    const failDriver = new LocalStorageDriver({ root: metaFailRoot });
    await expect(
      failDriver.put("docs/item.txt", "new-body", { customMetadata: { rev: "1" } }),
    ).rejects.toThrow();
    // Body rename already succeeded on disk, no temp files remain, and per-key lock was released!
    expect(await streamToText((await failDriver.get("docs/item.txt"))!.body)).toBe("new-body");
    expect((await failDriver.stat("docs/item.txt"))?.customMetadata).toBeUndefined();
    const docsEntries = await readdir(path.join(metaFailRoot, "docs"));
    expect(docsEntries.some((f) => f.startsWith(".sunx-tmp-"))).toBe(false);

    // Clearing the metadata dir obstacle allows subsequent mutations on the same key to succeed immediately
    await rm(blockingMetaFile, { force: true });
    const recovered = await failDriver.put("docs/item.txt", "recovered-body", {
      customMetadata: { rev: "2" },
    });
    expect(recovered.customMetadata).toEqual({ rev: "2" });
    expect((await failDriver.stat("docs/item.txt"))?.customMetadata).toEqual({ rev: "2" });

    // 6. deleteMetadataFile must propagate non-missing errors (e.g. directory blocking metaPath)
    //    on plain put(), copy(), and delete(), never returning false or leaving per-key lock stuck.
    const metaDelRoot = await makeTempDir("sunx-meta-del-err-");
    const delErrDriver = new LocalStorageDriver({ root: metaDelRoot });
    await delErrDriver.put("items/a.txt", "v1", { customMetadata: { rev: "1" } });
    const realDelRoot = await realpath(metaDelRoot);
    const itemMetaPath = metadataFilePath(path.join(realDelRoot, ".sunx-meta"), "items/a.txt");
    // Replace metadata file with a directory so rm(metaPath, { force: true }) throws EISDIR/ERR_FS_EISDIR!
    await rm(itemMetaPath, { force: true });
    await mkdir(itemMetaPath, { recursive: true });

    // Plain put() (which clears stale metadata) must propagate the metadata deletion error & release lock
    await expect(delErrDriver.put("items/a.txt", "v2-plain")).rejects.toThrow();
    // delete() must propagate the error rather than misreporting false ("file not found")
    await expect(delErrDriver.delete("items/a.txt")).rejects.toThrow();

    // Remove the blocking directory -> per-key lock was released so follow-up put/delete recover cleanly!
    await rm(itemMetaPath, { recursive: true, force: true });
    await delErrDriver.put("items/a.txt", "v3-clean");
    expect(await streamToText((await delErrDriver.get("items/a.txt"))!.body)).toBe("v3-clean");
    expect((await delErrDriver.stat("items/a.txt"))?.customMetadata).toBeUndefined();
    expect(await delErrDriver.delete("items/a.txt")).toBe(true);
  });
});
