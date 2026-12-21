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

  test("persists customMetadata and non-default contentType in .meta.json sidecar and honors maxKeyLength", async () => {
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

    // delete removes sidecar file on disk
    expect(await driver.delete("assets/copy.bin")).toBe(true);
    expect(await Bun.file(path.join(root, "assets", "copy.bin.meta.json")).exists()).toBe(false);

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
});
