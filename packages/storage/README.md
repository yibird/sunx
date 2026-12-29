# @sunxjs/storage

基于 `@sunxjs/core` 与 Bun 1.4+ 原生能力（`Bun.file`、`Bun.write`、`Bun.S3Client`）的统一对象与文件存储抽象，**零第三方运行时依赖**。内置内存驱动、本地文件系统驱动与 S3 兼容驱动（AWS S3、Cloudflare R2、MinIO、阿里云 OSS、腾讯云 COS），并支持多磁盘管理、命名空间隔离、流式体积限制、旁路观测与驱动契约测试套件。

可运行示例见 [`examples/basic.ts`](./examples/basic.ts)：

```sh
bun --cwd packages/storage example
```

## 快速开始

### 1. 在 `@sunxjs/core` 中接入（单磁盘）

```ts
import { createApp, defineModule, Injectable } from "@sunxjs/core";
import { LocalStorageDriver, Storage, StorageModule } from "@sunxjs/storage";

@Injectable(Storage)
class AvatarService {
  constructor(private readonly storage: Storage) {}

  async save(userId: string, bytes: Uint8Array) {
    return this.storage.put(`avatars/${userId}.png`, bytes, {
      contentType: "image/png",
    });
  }
}

const storageModule = StorageModule.forRoot({
  driver: new LocalStorageDriver({ root: "./uploads", cleanupEmptyDirs: true }),
  prefix: "app",
  maxObjectSize: 10 * 1024 * 1024, // 10 MiB
});

const feature = defineModule({
  name: "Users",
  imports: [storageModule],
  providers: [AvatarService],
  exports: [AvatarService],
});

const app = createApp({ name: "App", imports: [feature, storageModule] });
await app.init();
await app.start();

const storage = app.get(Storage);
await storage.put("hello.txt", "hello sunx");
console.log(await storage.getText("hello.txt"));

await app.close();
```

### 2. 多磁盘模式（`StorageManager`）

```ts
import {
  LocalStorageDriver,
  S3StorageDriver,
  Storage,
  StorageManager,
  StorageModule,
} from "@sunxjs/storage";

const storageModule = StorageModule.forRoot({
  default: "avatars",
  disks: {
    avatars: {
      driver: new S3StorageDriver({
        bucket: "avatars",
        endpoint: "https://<account-id>.r2.cloudflarestorage.com",
        accessKeyId: process.env.R2_ACCESS_KEY_ID,
        secretAccessKey: process.env.R2_SECRET_ACCESS_KEY,
      }),
    },
    temp: {
      driver: new LocalStorageDriver({ root: "/tmp/sunx-temp", cleanupEmptyDirs: true }),
      maxObjectSize: 50 * 1024 * 1024,
    },
  },
});
```

- `app.get(Storage)` 直接获取默认磁盘（`avatars`）。
- `app.get(StorageManager).disk("temp")` 按名称获取任意命名磁盘。
- `app.stop()` / `app.close()` 会自动幂等关闭受管磁盘资源。

### 3. 异步配置（`StorageModule.forRootAsync`）

```ts
import { S3StorageDriver, StorageModule } from "@sunxjs/storage";
import { AppConfig } from "./config.ts";

const storageModule = StorageModule.forRootAsync({
  inject: [AppConfig],
  useFactory: (config: AppConfig) => ({
    driver: new S3StorageDriver({
      bucket: config.values.s3.bucket,
      endpoint: config.values.s3.endpoint,
    }),
    prefix: config.values.s3.prefix,
  }),
});
```

### 4. 独立使用（不依赖 DI 容器）

```ts
import { createStorage, MemoryStorageDriver } from "@sunxjs/storage";

const storage = createStorage({
  driver: new MemoryStorageDriver({ maxBytes: 16 * 1024 * 1024 }),
  prefix: "tenant-a",
});

try {
  await storage.put("reports/2026.json", JSON.stringify({ ok: true }));
  const report = await storage.getJson<{ ok: boolean }>("reports/2026.json");
  console.log(report);
} finally {
  await storage.close();
}
```

## 公共 API

| 方法 | 说明 |
|---|---|
| `put(key, data, options?)` | 写入 `string \| Uint8Array \| ArrayBuffer \| ArrayBufferView \| Blob \| ReadableStream<Uint8Array>`，返回冻结的 `StorageObjectMetadata` |
| `get(key, options?)` | 读取 `{ body, metadata }`，不存在返回 `undefined`；支持 `{ range: { start, end? } }`（半开区间 `[start, end)`） |
| `getOrThrow(key, options?)` | 不存在时抛出 `StorageNotFoundError` |
| `getBytes` / `getText` / `getJson<T>` / `getStream` | 便捷读取完整字节、UTF-8 文本、JSON 或原始 `ReadableStream` |
| `stat(key)` / `exists(key)` | 获取冻结元数据或判断存在性 |
| `delete(key)` / `deleteMany(keys)` | 删除单个或批量对象（返回实际删除数量） |
| `copy(src, dst, options?)` / `move(src, dst, options?)` | 复制与移动（无原生 `copy` 时自动流式回退；`move` 在复制成功后才删除源对象） |
| `list(options?)` | 支持 `prefix`、`delimiter`、`limit`、`cursor` 分页列举，返回 `{ objects, prefixes, cursor?, truncated }` |
| `listAll(options?)` | `AsyncIterable<StorageObjectMetadata>`，自动按游标遍历全部对象 |
| `presign(key, options?)` | 生成预签名下载/上传 URL（默认 `GET`、`900` 秒）；不支持的驱动显式抛出 `StorageCapabilityError` |
| `scope(prefix)` | 返回绑定子前缀的轻量 `Storage` 视图（共享驱动与根生命周期；关闭子视图不影响父级） |
| `close()` | 幂等关闭由当前 `Storage` 拥有的驱动；同时实现 `onApplicationShutdown` / `onModuleDestroy` / `dispose` |

## 安全边界

- **Key 规范化**：拒绝空字符串、空字节 `\0`、ASCII 控制字符、反斜杠 `\`、Windows 盘符（`C:`）、UNC 路径（`//...`）、`.` / `..` 路径段、`//` 空段、末尾 `/` 与超过 `maxKeyLength`（默认 1024 UTF-8 字节）的 Key。
- **本地驱动防护与元数据隔离**：`LocalStorageDriver` 执行词法 Containment 校验与逐级 `lstat`/`realpath` 校验，阻断目录穿越与软链接逃逸；写入采用同目录临时文件（`.sunx-tmp-<uuid>`）+ `rename` 原子替换，失败自动清理临时文件。非默认 `contentType` 与 `customMetadata` 隔离存储在 `<root>/.sunx-meta/`（可通过 `metadataDir` 配置到 `root` 之外），不在业务目录生成 `*.meta.json` sidecar，也不禁用或隐藏 `.meta.json` 等业务后缀；不会自动读取或删除历史同级 `<key>.meta.json` 文件。
- **S3 `get()` 元数据语义**：因 `Bun.S3File.stream()` 不暴露 HTTP `Content-Length`/`Content-Range` 头且禁止全量缓冲，`S3StorageDriver.get()` 通过 `stat()`（`HEAD`）获取完整对象 `metadata.size`（缺失/空对象/空范围/越界范围为 1 RTT，非空流式读取为 `HEAD + GET` 2 RTT）。
- **流式体积上限**：`maxObjectSize` 对 `ReadableStream` 采用逐块计数透传流，超限立即中止上游并抛出 `StorageSizeLimitError`，不会无限缓存内存。
- **旁路隔离**：`StorageObserver`（同步抛错与异步 Promise 拒绝）与 `Logger` 失败均被隔离，不影响业务结果。

## 错误类型

所有错误均继承 `StorageError`，调用方应使用 `instanceof` 区分具体错误类型：

| 错误类 | 场景 |
|---|---|
| `StorageError` | 存储错误基类（含 JSON 解析失败等） |
| `StorageConfigurationError` | 配置、磁盘名、Range/List 参数或驱动实例非法 |
| `StorageKeyError` | Key / 前缀非法、路径穿越、软链接逃逸或超长 |
| `StorageNotFoundError` | `getOrThrow` / `copy` / `move` 目标对象不存在 |
| `StorageDriverError` | 底层驱动 I/O 或网络操作失败（保留 `operation`、`driver`、`cause`） |
| `StorageCapabilityError` | 驱动不支持所请求能力（如未配置 `presign`） |
| `StorageSizeLimitError` | 超过 `maxObjectSize` 或内存驱动 `maxBytes` / `maxObjects` |
| `StorageClosedError` | 在已关闭的 `Storage` 或 `StorageManager` 上执行操作 |

## 自定义驱动与契约测试

通过 `@sunxjs/storage/testing` 验证任意自定义 `StorageDriver` 实现：

```ts
import { verifyStorageDriverContract } from "@sunxjs/storage/testing";

await verifyStorageDriverContract(new MyCustomDriver(), {
  presign: true, // 若驱动支持 presign
});
```

## 测试与覆盖率

```sh
bun --cwd packages/storage typecheck
bun --cwd packages/storage test
bun --cwd packages/storage test:coverage
```
