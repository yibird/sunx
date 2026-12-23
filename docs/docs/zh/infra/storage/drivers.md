---
title: 内置存储驱动
---

# 内置存储驱动

`@sunxjs/storage` 开箱提供 3 个零第三方运行时依赖的内置驱动，覆盖**单元测试 / 内存暂存**、**单机本地盘 / 共享卷**与**生产云对象存储**全部场景。因为它们全部实现同一份 `StorageDriver` 契约，你可以只改启动配置就完成环境切换。

## 驱动选型横向对比

| 维度 | `MemoryStorageDriver` | `LocalStorageDriver` | `S3StorageDriver` |
| --- | --- | --- | --- |
| **底层实现** | 进程内 `Map` + `Uint8Array` | `Bun.file` / `Bun.write` + `node:fs/promises` | Bun 1.5+ 原生 `Bun.S3Client` |
| **持久化** | 进程内易失 | 本地文件系统 / NFS / EBS | 分布式对象存储（S3 / R2 / MinIO / OSS / COS） |
| **原生 `copy()`** | 是（内存深拷贝） | 是（`copyFile` + 原子 `rename`） | 否（由 `Storage` 自动流式 `get → put` 回退） |
| **原生 `deleteMany()`** | 是 | 是（去重 + 并发 `16`） | 是（去重 + 并发 `16`） |
| **预签名 `presign()`** | 可选自定义回调 | 可选自定义回调 | 原生支持（`GET` / `PUT` / `HEAD` / `DELETE`） |
| **`customMetadata`** | 原生内存保存 | 按需写入原子 `.meta.json` sidecar | 不支持（传入非空对象抛出 `StorageCapabilityError`） |
| **ETag 计算** | SHA-256 内容哈希 | 基于 `size` 与修改时间 O(1) 生成 | 远端对象存储返回 |
| **典型适用场景** | 单元测试、原型开发、有界内存暂存 | 单机部署、挂载持久卷、本地临时中转盘 | 无状态多副本生产集群、海量媒体与附件存储 |

---

## 1. `MemoryStorageDriver`（内存驱动）

零磁盘 I/O、完全确定性的内存对象存储，支持字节总容量与对象总数双重上限，非常适合单元测试、CI 环境与短生命周期临时对象。

### 配置选项（`MemoryStorageDriverOptions`）

| 选项 | 类型 | 默认值 | 说明 |
| --- | --- | --- | --- |
| `name` | `string` | `"memory"` | 驱动标识名（用于错误诊断与观测标签） |
| `maxKeyLength` | `number` | `1024` | 对象 Key 与前缀最大 UTF-8 字节长度（正整数） |
| `maxBytes` | `number` | `undefined`（不限） | 内存总字节容量上限；写入或复制超限时抛出 `StorageSizeLimitError` |
| `maxObjects` | `number` | `undefined`（不限） | 最大对象数量上限；新增对象超限时在读取流之前即刻抛出 `StorageSizeLimitError` |
| `presign` | `(key: string, options?: StoragePresignOptions) => string \| Promise<string>` | `undefined` | 可选自定义预签名回调（测试预签名流程时非常实用）；未提供时抛出 `StorageCapabilityError` |

### 额外检查与控制成员

| 成员 | 类型 | 说明 |
| --- | --- | --- |
| `size` / `objectCount` | `number` | 当前存储的对象总数（两者等价） |
| `usedBytes` | `number` | 当前占用的总字节数 |
| `clear()` | `void` | 立即清空所有对象并归零容量计数 |
| `close()` | `void` | 等价于 `clear()`，幂等释放内存 |

### 示例：有界临时缓存 + 测试用预签名桩

```ts
import { createStorage, MemoryStorageDriver } from "@sunxjs/storage";

const driver = new MemoryStorageDriver({
  name: "mem-scratch",
  maxBytes: 32 * 1024 * 1024, // 最多占用 32 MiB
  maxObjects: 5000,
  presign: (key, opts) =>
    `https://mock-cdn.local/${key}?method=${opts?.method ?? "GET"}&ttl=${opts?.expiresInSeconds ?? 900}`,
});

await using storage = createStorage({ driver, ownsDriver: true });
await storage.put("jobs/result.json", JSON.stringify({ ok: true }));
console.log("占用对象数:", driver.objectCount, "字节:", driver.usedBytes);

const url = await storage.presign("jobs/result.json", { expiresInSeconds: 60 });
console.log("模拟预签名 URL:", url);
```

---

## 2. `LocalStorageDriver`（本地文件系统驱动）

基于 `Bun.file` / `Bun.write` 与 `node:fs/promises` 构建，兼顾单机部署的简单性与生产级文件系统安全性。

### 配置选项（`LocalStorageDriverOptions`）

| 选项 | 类型 | 默认值 | 说明 |
| --- | --- | --- | --- |
| `root` | `string` | **必填** | 存储根目录路径（构造时自动 `path.resolve` 为绝对路径，可通过只读属性 `driver.root` 读取） |
| `name` | `string` | `"local"` | 驱动标识名 |
| `maxKeyLength` | `number` | `1024` | 对象 Key 与前缀最大 UTF-8 字节长度（正整数） |
| `cleanupEmptyDirs` | `boolean` | `false` | 删除对象后是否向上回收空父目录（严格停在 `root` 之内，绝不删除根目录自身） |
| `ensureRoot` | `boolean` | `true` | 写入或复制前若根目录尚不存在，是否自动递归创建 |
| `presign` | `(key: string, options?: StoragePresignOptions) => string \| Promise<string>` | `undefined` | 可选自定义签名 URL 回调（例如对接自建 HMAC 下载网关）；省略时抛出 `StorageCapabilityError` |

### 四大内建保障（默认开启，无需额外配置）

1. **双重路径防护与软链接隔离**：
   - 先执行 `normalizeStorageKey()` 与词法边界检查，随后沿目录段逐级调用 `lstat()`，仅在遇到符号链接时调用 `realpath()` 验证目标仍在 `realRoot` 之内。
   - **逃逸与悬空软链接拦截**：读、写、查询、删除或复制途经指向 `root` 外部的软链接或悬空软链接时，立即拒绝并抛出 `StorageKeyError`；指向 `root` 内部的合法软链接可安全跟随。
   - **`list()` 环检测与静默隔离**：列举时内置 `ancestors` 目录环检测，越界或悬空软链接会被静默跳过，绝不报错中断或泄露外部文件。
2. **临时文件 + `rename` 原子写入**：
   - `put()`（含 `ReadableStream` 流式落盘）与 `copy()` 先写入真实父目录下的 `.sunx-tmp-<uuid>` 临时文件，完成后原子 `rename()` 替换目标文件；发生任何异常均自动清理临时文件。
   - `list()` 自动忽略 `.sunx-tmp-` 临时文件，并发读者绝不会看到写了一半的脏文件。
3. **按需轻量化 `.meta.json` 元数据 sidecar**：
   - 仅当传入非空 `customMetadata` 或显式 `contentType` 与扩展名推断结果不一致时，才会在旁原子写入 `<file>.meta.json`；常规按扩展名推断的写入**零额外文件**。
   - 删除对象或覆盖写入为普通对象时自动清理 `.meta.json`；`list()` 自动排除所有 `.meta.json` 文件，业务完全无感知。
4. **有序早停分页 `list()`**：
   - 若 `prefix` 包含静态目录段，直接跳转至最深目录跳过无关扫描；目录内严格按 UTF-16 码元字典序排序，结合游标跳过、`delimiter` 目录折叠（自动忽略空目录）与 `limit` 达标即停，避免无谓全树 `stat()`。

### 示例：本地持久化目录 + 自建 HMAC 签名下载链接

```ts
import { createStorage, LocalStorageDriver } from "@sunxjs/storage";

const signingSecret = process.env.DOWNLOAD_SIGN_SECRET ?? "dev-secret";

const localDriver = new LocalStorageDriver({
  name: "local-uploads",
  root: "./data/uploads",
  cleanupEmptyDirs: true,
  ensureRoot: true,
  presign: (key, opts) => {
    const exp = Math.floor(Date.now() / 1000) + (opts?.expiresInSeconds ?? 900);
    const method = opts?.method ?? "GET";
    const sig = new Bun.CryptoHasher("sha256", signingSecret)
      .update(`${method}:${key}:${exp}`)
      .digest("hex");
    return `https://files.example.com/signed/${encodeURIComponent(key)}?exp=${exp}&sig=${sig}`;
  },
});

const storage = createStorage({ driver: localDriver, maxObjectSize: 50 * 1024 * 1024 });
console.log("绝对根目录:", localDriver.root);
```

---

## 3. `S3StorageDriver`（S3 兼容对象存储驱动）

基于 Bun 1.5+ 原生 `Bun.S3Client` 构建（零 AWS SDK 依赖），兼容 AWS S3、Cloudflare R2、MinIO、阿里云 OSS 与腾讯云 COS。

### 配置选项（`S3StorageDriverOptions`）

| 选项 | 类型 | 默认值 | 说明 |
| --- | --- | --- | --- |
| `name` | `string` | `"s3"` | 驱动标识名 |
| `maxKeyLength` | `number` | `1024` | 对象 Key 与前缀最大 UTF-8 字节长度（正整数） |
| `client` | `S3ClientLike` | `undefined` | 注入已有 `Bun.S3Client` 或离线单测 Mock；注入时 `driver.ownsClient === false` |
| `bucket` | `string` | 环境变量回退 | 存储桶名（未注入 `client` 时传给 `new Bun.S3Client()`） |
| `region` | `string` | 环境变量回退 | 区域标识（R2 通常为 `"auto"`） |
| `endpoint` | `string` | 环境变量回退 | 自定义 S3 兼容端点 URL |
| `accessKeyId` | `string` | 环境变量回退 | 访问密钥 ID |
| `secretAccessKey` | `string` | 环境变量回退 | 访问密钥 Secret |
| `sessionToken` | `string` | `undefined` | 临时 STS 会话令牌 |
| `virtualHostedStyle` | `boolean` | `undefined` | 是否启用 Virtual-Hosted 风格（MinIO 本地通常 `false`，阿里云 OSS 通常 `true`） |
| `acl` | `StorageAcl` | `undefined` | 默认对象访问控制列表（也可在单次 `put()` / `presign()` 中覆盖） |
| `storageClass` | `Bun.S3Options["storageClass"]` | `undefined` | 默认存储类型（如 `"STANDARD"`、`"STANDARD_IA"`） |
| `partSize` | `number` | Bun 默认 `5 MiB` | 流式分片上传单片字节大小（正整数） |
| `queueSize` | `number` | Bun 默认 `5` | 流式分片并发上传数（正整数） |
| `retry` | `number` | Bun 默认 `3` | 上传失败重试次数（非负整数） |
| `requestPayer` | `boolean` | `undefined` | Requester Pays 存储桶确认标记 |
| `skipExistenceCheckOnDelete` | `boolean` | `false` | 设为 `true` 时跳过删除前 `HEAD` 存在性检查，直接发 `DELETE` 并返回 `true`，将删除请求数减半 |

### 常见云厂商配置配方

```ts
import { S3StorageDriver } from "@sunxjs/storage";

// 1. AWS S3（支持默认环境变量 AWS_ACCESS_KEY_ID / AWS_SECRET_ACCESS_KEY / AWS_REGION / AWS_BUCKET）
export const awsS3Driver = new S3StorageDriver({
  name: "aws-s3",
  bucket: process.env.AWS_BUCKET,
  region: process.env.AWS_REGION ?? "us-east-1",
  storageClass: "STANDARD",
});

// 2. Cloudflare R2（流式分片与删除调优）
export const r2Driver = new S3StorageDriver({
  name: "r2-uploads",
  bucket: "app-uploads",
  region: "auto",
  endpoint: `https://${process.env.R2_ACCOUNT_ID}.r2.cloudflarestorage.com`,
  accessKeyId: process.env.R2_ACCESS_KEY_ID,
  secretAccessKey: process.env.R2_SECRET_ACCESS_KEY,
  partSize: 8 * 1024 * 1024,
  queueSize: 4,
  retry: 3,
  skipExistenceCheckOnDelete: true,
});

// 3. MinIO / 本地开发自建 S3 网关（Path-style）
export const minioDriver = new S3StorageDriver({
  name: "minio-local",
  bucket: "dev-assets",
  region: "us-east-1",
  endpoint: "http://127.0.0.1:9000",
  accessKeyId: process.env.MINIO_ROOT_USER,
  secretAccessKey: process.env.MINIO_ROOT_PASSWORD,
  virtualHostedStyle: false,
});

// 4. 阿里云 OSS（Virtual-hosted style）
export const ossDriver = new S3StorageDriver({
  name: "aliyun-oss",
  bucket: "my-prod-bucket",
  region: "oss-cn-hangzhou",
  endpoint: "https://oss-cn-hangzhou.aliyuncs.com",
  accessKeyId: process.env.OSS_ACCESS_KEY_ID,
  secretAccessKey: process.env.OSS_ACCESS_KEY_SECRET,
  virtualHostedStyle: true,
});
```

### `S3StorageDriver` 重要行为说明

:::warning 生产上线前必读的 4 个 S3 细节

1. **单次往返 `get()` 与 `stat()` 配合**：`S3StorageDriver.get()` 为了避免每次读取都额外多发一次 `HEAD` 请求，会直接发起一次 `GET` 并预读首块以识别 `404 / NoSuchKey`。因此 `get()` 返回的 `metadata.size` 仅为首块长度；当你需要对象的权威总大小（例如返回 HTTP `Content-Length` 或计算 HTTP 206 `Content-Range`）时，请先调用 `stat(key)`。
2. **`customMetadata` 能力声明**：Bun 原生 `Bun.S3Client` 当前不透传自定义用户元数据头，因此向 `S3StorageDriver.put()` 传入非空 `customMetadata` 会诚实抛出 `StorageCapabilityError("customMetadata", driver.name)`。建议将业务元信息存入数据库或放在 Key/JSON 清单中。
3. **`skipExistenceCheckOnDelete` 权衡**：S3 协议对不存在的 Key 执行 `DELETE` 也会返回成功。默认 `false` 会先发 `HEAD` 以严格返回对象删除前是否存在的 `boolean`；在批量清理且不关心是否原本存在的场景下，设为 `true` 可直接把删除请求数与延迟减半。
4. **流式上传与 `copy()` 回退**：传入 `ReadableStream<Uint8Array>` 时自动走 `file.writer()` 多片并发流式上传，失败时显式中止分片上传；调用 `Storage.copy()` / `move()` 时，门面会自动使用流式 `get → put` 回退并严格执行 `maxObjectSize` 限制。

:::

---

## 下一步

- 查看多磁盘分盘实践、HTTP 206 Range 播放、Multipart 流式上传与预签名直传：阅读 **[多磁盘与生产实践](/infra/storage/production-guide)**。
- 需要编写自定义驱动或为任意驱动叠加透明加密装饰器：阅读 **[自定义驱动、可观测与错误](/infra/storage/custom-extensions)**。
