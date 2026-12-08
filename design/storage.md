# `@sunx/storage` 设计文档

> 版本：1.0
> 状态：已定稿并实施
> 包名：`@sunx/storage`
> 运行时基线：Bun 1.4.4+（原生支持 `Bun.file`、`Bun.write`、`Bun.S3Client`）
> 错误码段：`SXT7000`–`SXT7999`（`STORAGE_ERROR_CODES`）

---

## 1. 目标与定位

`@sunx/storage` 为 Sunx 应用提供统一、类型安全、生产级、**零第三方运行时依赖**的对象/文件存储抽象，屏蔽内存存储、本地磁盘文件系统与 S3 兼容对象存储（AWS S3、Cloudflare R2、MinIO、阿里云 OSS、腾讯云 COS 等）的底层差异。

### 核心目标
1. **统一操作契约**：`put` / `get` / `getBytes` / `getText` / `getJson` / `getStream` / `stat` / `exists` / `delete` / `deleteMany` / `copy` / `move` / `list` / `presign`。
2. **零第三方运行时依赖**：基于 Bun 1.4+ 原生 `Bun.file`、`Bun.write` 与 `Bun.S3Client`，开箱即用提供 `MemoryStorageDriver`、`LocalStorageDriver` 与 `S3StorageDriver`。
3. **多磁盘管理（Multi-Disk）**：通过 `StorageManager` 支持默认磁盘 + 命名磁盘（如 `avatars` 走公开 R2、`exports` 走私有 S3、`temp` 走本地磁盘），单磁盘应用也可直接注入 `Storage`。
4. **默认安全**：
   - 严格路径规范化与目录穿越防护（拒绝 `..`、空字节 `\0`、控制字符、Windows 盘符/UNC 路径、反斜杠绕过、超长 Key）。
   - `LocalStorageDriver` 采用临时文件 + 原子重命名（atomic write），校验真实路径不逃逸根目录（防止软链接逃逸），删除后可按需清理空父目录。
   - 可选 `maxObjectSize` 写入体积上限保护，防止单次大对象上传打爆内存/磁盘。
5. **流式优先、低内存占用**：支持 `ReadableStream<Uint8Array>`、`Blob`、`Uint8Array`、`ArrayBuffer`、`string` 写入，支持流式读取与字节范围（Range）读取，大文件不强制全量驻留内存。
6. **诚实能力边界**：不支持 `presign` 的驱动显式抛出 `StorageCapabilityError`（`SXT7005`），不静默返回无效链接；同时允许 `LocalStorageDriver` / `MemoryStorageDriver` 注入自定义 `presign` 签名器以适配自建下载网关。
7. **可观测与可测试**：提供 `StorageObserver`（旁路异常隔离）与 `@sunx/storage/testing` 驱动契约测试套件 `verifyStorageDriverContract()`。

### 非目标
- 不内置图片裁剪、病毒扫描、视频转码或 CDN 刷新。
- 不替业务自动把所有文件直接暴露为 HTTP 静态目录（由 `@sunx/http` 路由显式控制鉴权与 Range 响应）。
- 不实现 POSIX 文件锁或分布式文件系统事务。

---

## 2. 架构与分层

```text
Application / Service
        │
        ├── Storage（默认磁盘门面，直接注入）
        └── StorageManager（多磁盘注册表：disk("avatars") / default）
                │
                ▼
         Storage（统一 Key 校验、前缀隔离、大小限制、观测、错误包装）
                │
                ▼
          StorageDriver（极简后端契约）
        ┌───────┼───────────┐
        ▼       ▼           ▼
   Memory    LocalFs      S3Client (Bun 原生)
   Driver    Driver       Driver (AWS/R2/MinIO/OSS/COS)
```

---

## 3. 核心契约

### 3.1 Key 规范化与安全规则
- 逻辑 Key 必须为非空字符串，默认最大长度 `1024` 字节/字符（可配置 `maxKeyLength`）。
- 统一以 `/` 作为逻辑分隔符，自动去除前导 `/`（可配置是否允许），拒绝：
  - 空字节 `\0` 与 ASCII 控制字符（`0x00–0x1F`、`0x7F`）；
  - 反斜杠 `\`（避免 Windows/POSIX 语义分裂）；
  - 任意路径段为 `.` 或 `..`；
  - Windows 盘符（如 `C:`）或 UNC 风格路径；
  - 连续空段 `//` 或以 `/` 结尾的对象键（对象键不能是目录）。
- 支持 `prefix` 命名空间前缀隔离：对驱动透明拼接物理 Key，对外 `list()` 自动剥离前缀还原逻辑 Key，杜绝越界读写。

### 3.2 `StorageDriver` 契约
```ts
export interface StorageObjectMetadata {
  readonly key: string;
  readonly size: number;
  readonly contentType?: string;
  readonly etag?: string;
  readonly lastModified?: Date;
  readonly customMetadata?: Readonly<Record<string, string>>;
}

export interface StorageReadResult {
  readonly body: ReadableStream<Uint8Array>;
  readonly metadata: StorageObjectMetadata;
}

export interface StorageDriver {
  readonly name: string;
  put(key: string, data: StorageData, options?: StoragePutOptions): Promise<StorageObjectMetadata>;
  get(key: string, options?: StorageGetOptions): Promise<StorageReadResult | undefined>;
  stat(key: string): Promise<StorageObjectMetadata | undefined>;
  exists(key: string): Promise<boolean>;
  delete(key: string): Promise<boolean>;
  deleteMany?(keys: readonly string[]): Promise<number>;
  copy?(sourceKey: string, destinationKey: string, options?: StorageCopyOptions): Promise<StorageObjectMetadata>;
  list(options?: StorageListOptions): Promise<StorageListResult>;
  presign?(key: string, options?: StoragePresignOptions): string | Promise<string>;
  close?(): Promise<void> | void;
}
```

### 3.3 `Storage` 公共 API
- `put(key, data, options?)`: 写入对象（支持 `string | Uint8Array | ArrayBuffer | ArrayBufferView | Blob | ReadableStream<Uint8Array>`），返回冻结的 `StorageObjectMetadata`。
- `get(key, options?)`: 读取流与元数据；不存在返回 `undefined`。支持 `{ range?: { start: number; end?: number } }`。
- `getOrThrow(key, options?)`: 不存在时抛出 `StorageNotFoundError`（`SXT7003`）。
- `getBytes(key, options?)` / `getText(key, options?)` / `getJson<T>(key, options?)`: 便捷读取方法。
- `getStream(key, options?)`: 直接返回 `ReadableStream<Uint8Array> | undefined`。
- `stat(key)` / `exists(key)`: 获取元数据或判断存在性。
- `delete(key)` / `deleteMany(keys)`: 删除单个或批量对象（返回实际删除数）。
- `copy(source, destination, options?)` / `move(source, destination, options?)`: 复制与移动（驱动未提供原生 `copy` 时自动流式回退，且 `move` 在复制成功后才删除源对象）。
- `list(options?)`: 支持 `prefix`、`delimiter`、`limit`、`cursor` 分页列举，返回 `{ objects, prefixes, cursor, truncated }`。
- `listAll(options?)`: 返回 `AsyncIterable<StorageObjectMetadata>`，自动按游标分页遍历全部匹配对象，降低调用成本。
- `presign(key, options?)`: 生成预签名下载/上传 URL（`method?: "GET" | "PUT"`、`expiresInSeconds` 默认 900s）。
- `scope(prefix)`: 返回绑定子前缀的轻量只读 `Storage` 视图（共享同一底层驱动与生命周期，零额外资源创建）。
- `close()` + `onApplicationShutdown()` + `onModuleDestroy()` + `dispose()`: 幂等释放所拥有的驱动资源。

---

## 4. 内置驱动说明

### 4.1 `MemoryStorageDriver`
- 使用 `Map<string, StoredEntry>` 存储字节数组与元数据，支持 `maxBytes` / `maxObjects` 上限保护（超限时抛出 `StorageSizeLimitError`），支持 Range 切片读取、前缀/分隔符分页列举与可选自定义 `presign` 回调。
- 零 I/O，适用于单元测试与短生命周期缓存型文件。

### 4.2 `LocalStorageDriver`
- 基于指定 `root` 目录与 Bun 原生 `Bun.file` / `Bun.write` / `node:fs/promises`。
- **路径安全**：`resolveSafePath()` 解析绝对路径并校验仍位于 `root` 之内，同时检查已存在父目录 `realpath`，彻底阻断目录穿越与软链接逃逸。
- **原子写入**：先写入同目录临时文件（`.sunx-tmp-<uuid>`），落盘完成后 `rename` 替换目标文件，失败自动清理临时文件，防止半截损坏文件。
- **Content-Type & ETag**：基于扩展名推断常见 MIME 类型，并可选写入/读取轻量属性；支持 Range 流读取、`list` 递归/非递归（`delimiter: "/"`）游标分页。
- **可选 `presign` 回调**：允许用户接入自建签名下载路由，未配置时诚实抛出 `StorageCapabilityError`。

### 4.3 `S3StorageDriver`
- 直接封装 Bun 1.4+ 原生 `Bun.S3Client`（也支持注入自定义/Mock `S3ClientLike` 实例，确保 100% 单元测试覆盖）。
- 自动适配 `put`（支持 `ReadableStream` 分片流式上传 `file.writer()` 与普通写入 `client.write()`）、`get`（支持 `file.slice(start, end)` Range 读取）、`stat`、`exists`、`delete`、`list`（映射 `continuationToken` / `commonPrefixes` / `isTruncated`）、`presign`（`GET` / `PUT` / `HEAD` / `DELETE`、`acl`、`contentType`、`expiresIn`）。
- 兼容 AWS S3、Cloudflare R2、MinIO、阿里云 OSS、腾讯云 COS。

---

## 5. `@sunx/core` 集成

```ts
// 单磁盘模式（最简用法）
const storageModule = StorageModule.forRoot({
  driver: new LocalStorageDriver({ root: "./uploads" }),
  prefix: "app",
});

// 多磁盘模式
const multiStorage = StorageModule.forRoot({
  default: "avatars",
  disks: {
    avatars: { driver: new S3StorageDriver({ bucket: "avatars", endpoint: "..." }) },
    temp: { driver: new LocalStorageDriver({ root: "/tmp/sunx" }) },
  },
});

// 异步工厂配置
const asyncStorage = StorageModule.forRootAsync({
  inject: [CONFIG],
  useFactory: (config) => ({
    driver: new S3StorageDriver({ bucket: config.getOrThrow("s3.bucket") }),
  }),
});
```

- 默认导出 `Storage`（指向默认磁盘）与 `StorageManager`（可按名获取任意磁盘 `manager.disk("temp")`）。
- 遵循 Core 生命周期：应用关闭或启动回滚时自动关闭由模块管理的存储实例。

---

## 6. 错误码表

| 错误码 | 错误类 | 场景 |
|---|---|---|
| `SXT7000` | `StorageError` | 存储错误基类 |
| `SXT7001` | `StorageConfigurationError` | 配置、磁盘名或驱动实例非法 |
| `SXT7002` | `StorageKeyError` | 对象 Key 非法、路径穿越或超长 |
| `SXT7003` | `StorageNotFoundError` | `getOrThrow` / `copy` / `move` 目标对象不存在 |
| `SXT7004` | `StorageDriverError` | 底层驱动 I/O 或网络操作失败（保留 `cause`、`driver`、`operation`） |
| `SXT7005` | `StorageCapabilityError` | 驱动不支持所请求的能力（如未配置 `presign`） |
| `SXT7006` | `StorageSizeLimitError` | 写入对象超过 `maxObjectSize` 或内存驱动容量上限 |
| `SXT7007` | `StorageClosedError` | 在已关闭的 `Storage` / `StorageManager` 上执行操作 |
