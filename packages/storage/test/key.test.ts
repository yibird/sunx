import { describe, expect, test } from "bun:test";
import {
  inferContentType,
  joinStorageKey,
  normalizeStorageKey,
  normalizeStoragePrefix,
  STORAGE_ERROR_CODES,
  StorageConfigurationError,
  StorageKeyError,
  stripStoragePrefix,
} from "../index.ts";

describe("normalizeStorageKey", () => {
  test("accepts valid keys and strips single leading slash by default", () => {
    expect(normalizeStorageKey("hello.txt")).toBe("hello.txt");
    expect(normalizeStorageKey("/hello.txt")).toBe("hello.txt");
    expect(normalizeStorageKey("a/b/c-1_2.v1.json")).toBe("a/b/c-1_2.v1.json");
    expect(normalizeStorageKey("/tenants/acme/doc.pdf")).toBe("tenants/acme/doc.pdf");
    expect(normalizeStorageKey("中文/报告 2026.txt")).toBe("中文/报告 2026.txt");
  });

  test("rejects leading slash when allowLeadingSlash is false", () => {
    expect(() => normalizeStorageKey("/hello.txt", { allowLeadingSlash: false })).toThrow(
      StorageKeyError,
    );
    expect(normalizeStorageKey("hello.txt", { allowLeadingSlash: false })).toBe("hello.txt");
  });

  test("rejects empty, non-string, and slash-only keys", () => {
    const invalid: unknown[] = ["", "/", "///", null, undefined, 123];
    for (const value of invalid) {
      expect(() => normalizeStorageKey(value as string)).toThrow(StorageKeyError);
    }
  });

  test("rejects path traversal, dot segments, backslashes, UNC, Windows drive letters, control chars, and trailing slash", () => {
    const forbidden = [
      ".",
      "..",
      "./a.txt",
      "../secret.txt",
      "a/../b.txt",
      "a/./b.txt",
      "a/..",
      "a\\b.txt",
      "\\\\server\\share\\file.txt",
      "//server/share/file.txt",
      "//a.txt",
      "a//b.txt",
      "a/b/",
      "C:file.txt",
      "C:/Windows/System32/drivers/etc/hosts",
      "/c:/secret.txt",
      "a/D:/b.txt",
      "file\0.txt",
      "line\nbreak.txt",
      "carriage\rreturn.txt",
      "tab\tchar.txt",
      "del\x7fchar.txt",
      "ctrl\x01char.txt",
    ];

    for (const bad of forbidden) {
      try {
        normalizeStorageKey(bad);
        throw new Error(`Expected "${bad}" to be rejected`);
      } catch (error) {
        expect(error).toBeInstanceOf(StorageKeyError);
        expect((error as StorageKeyError).code).toBe(STORAGE_ERROR_CODES.Key);
      }
    }
  });

  test("enforces maxKeyLength by UTF-8 byte length", () => {
    expect(normalizeStorageKey("a".repeat(16), { maxKeyLength: 16 })).toBe("a".repeat(16));
    expect(() => normalizeStorageKey("a".repeat(17), { maxKeyLength: 16 })).toThrow(
      StorageKeyError,
    );
    // 每个中文字符占 3 UTF-8 字节：4 个中文字符 = 12 字节 > 10
    expect(() => normalizeStorageKey("中文测试", { maxKeyLength: 10 })).toThrow(StorageKeyError);
    expect(normalizeStorageKey("中文测试", { maxKeyLength: 12 })).toBe("中文测试");
    expect(() => normalizeStorageKey("ok.txt", { maxKeyLength: 0 })).toThrow(
      StorageConfigurationError,
    );
    expect(() => normalizeStorageKey("ok.txt", { maxKeyLength: -5 })).toThrow(
      StorageConfigurationError,
    );
  });
});

describe("normalizeStoragePrefix / joinStorageKey / stripStoragePrefix", () => {
  test("normalizes prefixes with optional trailing slash preservation", () => {
    expect(normalizeStoragePrefix(undefined)).toBe("");
    expect(normalizeStoragePrefix("")).toBe("");
    expect(normalizeStoragePrefix("app/")).toBe("app");
    expect(normalizeStoragePrefix("/app/v1/")).toBe("app/v1");
    expect(normalizeStoragePrefix("logs/", { preserveTrailingSlash: true })).toBe("logs/");
    expect(normalizeStoragePrefix("logs/2026-", { preserveTrailingSlash: true })).toBe(
      "logs/2026-",
    );
    expect(() => normalizeStoragePrefix("/")).toThrow(StorageKeyError);
    expect(() => normalizeStoragePrefix("a//b")).toThrow(StorageKeyError);
    expect(() => normalizeStoragePrefix("a/../b")).toThrow(StorageKeyError);
    expect(() => normalizeStoragePrefix(123 as unknown as string)).toThrow(StorageKeyError);
  });

  test("joins and strips prefixes strictly on directory boundaries", () => {
    expect(joinStorageKey("", "a/b.txt")).toBe("a/b.txt");
    expect(joinStorageKey(undefined, "/a/b.txt")).toBe("a/b.txt");
    expect(joinStorageKey("app/", "a/b.txt")).toBe("app/a/b.txt");
    expect(() => joinStorageKey("app", "1234567890", { maxKeyLength: 10 })).toThrow(
      StorageKeyError,
    );

    expect(stripStoragePrefix("a/b.txt", "")).toBe("a/b.txt");
    expect(stripStoragePrefix("app/a/b.txt", "app")).toBe("a/b.txt");
    expect(stripStoragePrefix("app/dir/", "app/")).toBe("dir/");
    // 兄弟前缀 app2 不得误匹配 app
    expect(stripStoragePrefix("app2/a.txt", "app")).toBeUndefined();
    expect(stripStoragePrefix("app", "app")).toBeUndefined();
  });
});

describe("inferContentType", () => {
  test("infers standard MIME types case-insensitively and returns undefined for unknown", () => {
    expect(inferContentType("doc.txt")).toBe("text/plain; charset=utf-8");
    expect(inferContentType("nested/DATA.JSON")).toBe("application/json; charset=utf-8");
    expect(inferContentType("images/avatar.PNG")).toBe("image/png");
    expect(inferContentType("assets/icon.svg")).toBe("image/svg+xml");
    expect(inferContentType("downloads/manual.pdf")).toBe("application/pdf");
    expect(inferContentType("app/module.wasm")).toBe("application/wasm");
    expect(inferContentType("fonts/inter.woff2")).toBe("font/woff2");
    expect(inferContentType(".gitignore")).toBeUndefined();
    expect(inferContentType("README")).toBeUndefined();
    expect(inferContentType("trailing.")).toBeUndefined();
    expect(inferContentType("archive.unknownext")).toBeUndefined();
  });
});
