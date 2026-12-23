---
title: 契约测试
---

# 驱动契约测试（`@sunxjs/storage/testing`）

`@sunxjs/storage/testing` 导出的 `verifyStorageDriverContract()` 不绑定任何特定测试框架——无论你使用 `bun test`、Vitest 还是独立 CI 脚本，只需 `await verifyStorageDriverContract(driver, options)`，即可一键验证任意 `StorageDriver` 是否完整满足 Sunx 存储契约；任何断言失败都会抛出带有精确用例名的 `Error`（格式：`StorageDriver contract failed [<caseName>]: ...`）。

---

## 覆盖的 10 项核心契约

1. **缺失对象语义**：`get()` / `stat()` 返回 `undefined`，`exists()` / `delete()` 返回 `false`。
2. **文本写入、元数据与覆盖写**：校验 `key`、`size`、覆盖后的最新大小与读取内容。
3. **0 字节空对象**：确保空文件可正常 `put`、`exists`、`stat` 与 `get` 读取出 0 字节。
4. **多负载类型读写**：验证二进制 `Uint8Array`（含 `0x00` 与 `0xFF` 字节）、JSON 文本与 `ReadableStream<Uint8Array>` 端到端一致性。
5. **半开区间 `Range` 边界**：覆盖中间切片 `[4, 10)`、读至末尾 `[10, EOF)`、空切片 `[5, 5)` 与越界切片 `[100, EOF)`。
6. **可选原生 `copy()`**：校验复制后元数据与字节内容一致，以及源对象缺失时抛错。
7. **`list()` 完整语义**：校验 `prefix` 过滤、`delimiter: "/"` 目录折叠（`objects` 与 `prefixes`）以及多页 `limit` + `cursor` 游标分页完整性。
8. **幂等 `delete()` 与可选原生 `deleteMany()`**：重复删除返回 `false`，批量删除返回精确的实际删除数量。
9. **可选 `presign()`**：支持强制校验、跳过或自动探测（返回非空 URL 或诚实抛出 `StorageCapabilityError` 均视为合规）。
10. **可选 `close()` 与自动清理**：在 `finally` 块中按隔离前缀自动清理本次测试产生的所有临时对象，不污染真实存储桶。

---

## `StorageDriverContractOptions` 参数速查

| 选项 | 类型 | 默认值 | 说明 |
| --- | --- | --- | --- |
| `prefix` | `string` | 随机 `sunx-contract/<uuid>` | 测试隔离路径前缀（自动去除首尾斜杠），避免污染已有数据 |
| `presign` | `boolean` | 自动探测 | `true` 强制验证 `GET` / `PUT` 返回非空 URL；`false` 跳过；省略时若驱动实现 `presign()`，返回非空 URL 或抛出 `StorageCapabilityError` 均通过 |
| `copy` | `boolean` | `typeof driver.copy === "function"` | 是否验证原生 `copy()` |
| `deleteMany` | `boolean` | `typeof driver.deleteMany === "function"` | 是否验证原生 `deleteMany()` |
| `close` | `boolean` | `false` | 设为 `true` 时在套件末尾调用并验证 `driver.close()` |

---

## 实战示例：`bun test` 验证内置与自定义驱动

```ts
// storage-drivers.test.ts — 运行命令：bun test storage-drivers.test.ts
import { describe, test } from "bun:test";
import { mkdtemp, rm } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { LocalStorageDriver, MemoryStorageDriver } from "@sunxjs/storage";
import { verifyStorageDriverContract } from "@sunxjs/storage/testing";
import { SqliteStorageDriver } from "./sqlite-storage-driver.ts";
import { EncryptedStorageDriver } from "./encrypted-storage-driver.ts";

describe("StorageDriver 契约测试套件", () => {
  test("LocalStorageDriver（临时目录）", async () => {
    const tmpRoot = await mkdtemp(path.join(os.tmpdir(), "sunx-storage-contract-"));
    try {
      const driver = new LocalStorageDriver({ root: tmpRoot, cleanupEmptyDirs: true });
      await verifyStorageDriverContract(driver, {
        copy: true,
        deleteMany: true,
      });
    } finally {
      await rm(tmpRoot, { recursive: true, force: true });
    }
  });

  test("SqliteStorageDriver（原生 copy / deleteMany / 自定义 presign / close）", async () => {
    const driver = new SqliteStorageDriver({
      filename: ":memory:",
      presign: (key, opts) =>
        `https://files.example.internal/${key}?method=${opts?.method ?? "GET"}&ttl=${opts?.expiresInSeconds ?? 900}`,
    });

    await verifyStorageDriverContract(driver, {
      prefix: "contract/sqlite",
      presign: true,
      copy: true,
      deleteMany: true,
      close: true,
    });
  });

  test("EncryptedStorageDriver 包装 MemoryStorageDriver", async () => {
    const secret = crypto.getRandomValues(new Uint8Array(32));
    const driver = new EncryptedStorageDriver(new MemoryStorageDriver(), secret);

    // 省略 presign 进入自动探测模式：抛出 StorageCapabilityError 即判定合规
    await verifyStorageDriverContract(driver, {
      copy: false,
      deleteMany: true,
      close: true,
    });
  });
});
```

:::tip 针对真实 S3 / MinIO 运行集成契约测试

在预发或 CI 集成环境中，可以直接把 `new S3StorageDriver({ bucket, endpoint, ... })` 传入 `verifyStorageDriverContract(driver, { prefix: "ci-contract", presign: true, copy: false, deleteMany: true })`。套件会在 `finally` 中自动分页删除 `ci-contract/` 下创建的全部临时对象，确保测试桶保持整洁。

:::

---

## 下一步

- 回到 **[对象存储总览](/infra/storage)** 或 **[快速开始与模块配置](/infra/storage/quick-start)**。
- 查看完整自定义驱动与加密装饰器源码：**[自定义驱动、可观测与错误](/infra/storage/custom-extensions)**。
