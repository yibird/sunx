---
title: 流式传输、安全与多磁盘
---

# 流式传输、安全与多磁盘

当你把对象存储推向生产环境，真正决定系统稳定性的往往不是 `put` / `get` 能否跑通，而是这五个问题：大文件会不会撑爆内存？恶意文件名和软链接会不会越权读到 `/etc/passwd`？怎么让浏览器直传 S3/R2 不压垮应用带宽？海量对象如何低开销分页？进程退出时如何优雅释放资源？

这一章围绕这五个生产议题逐一展开。

---

## 1. 大文件流式传输与 HTTP 206 Range 读取

### 端到端流式读写（零全量缓冲）

`Storage.put()` 原生接受 Web 标准 `ReadableStream<Uint8Array>`，`Storage.get()` 与 `Storage.getStream()` 原生返回 `ReadableStream<Uint8Array>`：

- **`LocalStorageDriver`**：通过 `Bun.file(tmpPath).writer()` 逐块流式落盘至临时文件再原子 `rename`；读取时直接返回 `Bun.file(path).stream()`。
- **`S3StorageDriver`**：写入流时自动通过 `Bun.S3Client` 的 `file.writer()` 执行多片并发流式上传（`partSize` / `queueSize` / `retry` 可调），失败时显式中止分片上传；读取时直接返回 `file.stream()`。

### 半开区间 `Range` 字节分片读取

`get()`、`getOrThrow()`、`getBytes()`、`getText()`、`getStream()` 均支持 `options.range: { start, end? }`：

- 语义与 `Blob.slice(start, end)` / `Uint8Array.subarray(start, end)` 完全一致：**`start` 包含（从 `0` 开始），`end` 不包含**；省略 `end` 表示一直读到文件末尾。
- 当 `start >= object.size` 或 `start === end` 时，所有内置驱动（包括 `S3StorageDriver`）都会直接返回 **0 字节空流**，不会触发 S3 的 `416 InvalidRange` 错误；对于 0 字节对象也不会发起多余的 S3 GET 请求。
- 参数非法（例如 `start < 0`、`end < start` 或非整数）会在触达驱动前抛出 `StorageConfigurationError`（`SXT7001`）。

### 生产示例：HTTP 206 视频 / 大文件断点续传端点

```ts
import { Injectable } from "@sunx/core";
import { Controller, Get, NotFoundError, type Input } from "@sunx/http";
import { Storage } from "@sunx/storage";

@Injectable(Storage)
@Controller("/media")
export class MediaStreamController {
  constructor(private readonly storage: Storage) {}

  @Get("/:key")
  async streamMedia(input: Input<{}, "/media/:key">) {
    const key = `videos/${input.params.key}`;
    const meta = await this.storage.stat(key);
    if (!meta) throw new NotFoundError("Media object not found.");

    const rangeHeader = input.headers.get("range");
    const contentType = meta.contentType ?? "application/octet-stream";

    // 无 Range 头：返回完整流（200 OK）
    if (!rangeHeader) {
      const obj = await this.storage.getOrThrow(key);
      return new Response(obj.body, {
        status: 200,
        headers: {
          "Content-Type": contentType,
          "Content-Length": String(meta.size),
          "Accept-Ranges": "bytes",
          ...(meta.etag ? { ETag: meta.etag } : {}),
        },
      });
    }

    // 解析标准 HTTP Range: bytes=<start>-<end?>（HTTP Range 是闭区间，需转为半开区间 end + 1）
    const match = /^bytes=(\d+)-(\d*)$/.exec(rangeHeader.trim());
    if (!match || meta.size === 0) {
      return new Response(null, {
        status: 416,
        headers: { "Content-Range": `bytes */${meta.size}` },
      });
    }

    const start = Number(match[1]);
    const inclusiveEnd = match[2] ? Math.min(Number(match[2]), meta.size - 1) : meta.size - 1;
    if (start > inclusiveEnd || start >= meta.size) {
      return new Response(null, {
        status: 416,
        headers: { "Content-Range": `bytes */${meta.size}` },
      });
    }

    // StorageRange 为半开区间 [start, inclusiveEnd + 1)
    const slice = await this.storage.getOrThrow(key, {
      range: { start, end: inclusiveEnd + 1 },
    });
    const chunkLength = inclusiveEnd - start + 1;

    return new Response(slice.body, {
      status: 206,
      headers: {
        "Content-Type": contentType,
        "Content-Length": String(chunkLength),
        "Content-Range": `bytes ${start}-${inclusiveEnd}/${meta.size}`,
        "Accept-Ranges": "bytes",
        ...(meta.etag ? { ETag: meta.etag } : {}),
      },
    });
  }
}
```

---

## 2. 流式体积上限保护（`maxObjectSize` 防 OOM）

对不可信的用户上传流，仅靠 HTTP `Content-Length` 头部并不安全（分块传输 `Transfer-Encoding: chunked` 可能省略长度，或客户端可能伪造长度）。在 `StorageOptions` 中配置 `maxObjectSize` 后，门面会在每一处写入入口强制护航：

- **已知大小负载**（`string`、`Uint8Array`、`ArrayBuffer`、`ArrayBufferView`、`Blob`）：在写入驱动前立即检查字节大小，超限直接抛出 `StorageSizeLimitError`（`SXT7006`）。
- **流式负载**（`ReadableStream<Uint8Array>`）：自动包裹一层逐块计数的透传流；一旦累计字节超过 `maxObjectSize`，**立即取消上游流**并抛出 `StorageSizeLimitError`，全程无需将文件缓冲进内存。
- **`copy()` / `move()` 同样受保护**：原生 `copy()` 前会先 `stat()` 预检源对象大小；回退流式复制路径会同时预检源元数据并对复制流施加逐块计数保护。

:::info 内存驱动的双重容量保护

如果你在临时缓存盘或测试环境使用 `MemoryStorageDriver`，还可以额外配置驱动级的 `maxBytes`（总内存字节上限）与 `maxObjects`（最大对象数上限）；触发时同样抛出 `StorageSizeLimitError`（`SXT7006`）。

:::

### 生产实战：`@sunx/http` Multipart 流式上传与下载

结合 [`@sunx/http`](/web/validation) 的 `limits`（上传文件数、单文件体积与 MIME 白名单）和 `Storage` 的 `maxObjectSize` + `scope()`，可将上传的 `File.stream()` 直接流式写入存储驱动：

```ts
import { Injectable } from "@sunx/core";
import {
  BadRequestError,
  Controller,
  Get,
  NotFoundError,
  Post,
  createSchemaAdapter,
  defineRouteSchemas,
  type Input,
} from "@sunx/http";
import { Storage, StorageManager, StorageSizeLimitError } from "@sunx/storage";

const uploadSchema = defineRouteSchemas({
  params: createSchemaAdapter<{ tenantId: string }>((raw) => {
    const id = (raw as Record<string, string>).tenantId;
    if (!id || !/^[a-z0-9-]+$/i.test(id)) {
      return { issues: [{ path: ["tenantId"], message: "Invalid tenantId" }] };
    }
    return { value: { tenantId: id } };
  }),
  body: createSchemaAdapter<{ file: File }>((raw) => {
    const file = (raw as Record<string, unknown>)?.file;
    if (!(file instanceof File)) {
      return { issues: [{ path: ["file"], message: "Expected multipart file field 'file'" }] };
    }
    return { value: { file } };
  }),
  limits: {
    maxFiles: 1,
    maxFileSize: 20 * 1024 * 1024, // HTTP 层前置拦截超大文件（413）
    allowedMimeTypes: ["image/*", "application/pdf"], // 不匹配返回 415
  },
});

@Injectable(StorageManager)
@Controller("/tenants/:tenantId/files")
export class FileUploadController {
  private readonly uploads: Storage;

  constructor(storageManager: StorageManager) {
    this.uploads = storageManager.disk("uploads");
  }

  @Post("/", uploadSchema)
  async upload(input: Input<typeof uploadSchema>) {
    const { tenantId } = input.params;
    const { file } = input.body;
    const ext = file.name.includes(".") ? file.name.slice(file.name.lastIndexOf(".")).toLowerCase() : "";
    const objectKey = `${crypto.randomUUID()}${ext}`;

    // 绑定租户沙箱视图，将 File.stream() 直接流式写入存储驱动
    const tenantDisk = this.uploads.scope(`tenants/${tenantId}`);
    try {
      const metadata = await tenantDisk.put(objectKey, file.stream(), {
        contentType: file.type || undefined,
        customMetadata: { originalName: file.name },
      });
      return {
        key: metadata.key,
        size: metadata.size,
        contentType: metadata.contentType,
        etag: metadata.etag,
      };
    } catch (error) {
      if (error instanceof StorageSizeLimitError) {
        throw new BadRequestError("File exceeds storage size limit.");
      }
      throw error;
    }
  }

  @Get("/:key")
  async download(input: Input<{}, "/tenants/:tenantId/files/:key">) {
    const tenantDisk = this.uploads.scope(`tenants/${input.params.tenantId}`);
    const obj = await tenantDisk.get(input.params.key);
    if (!obj) throw new NotFoundError("File not found.");

    return new Response(obj.body, {
      headers: {
        "Content-Type": obj.metadata.contentType ?? "application/octet-stream",
        "Content-Length": String(obj.metadata.size),
        ...(obj.metadata.etag ? { ETag: obj.metadata.etag } : {}),
      },
    });
  }
}
```

---

## 3. `LocalStorageDriver` 安全与原子性保障

本地磁盘存储最容易踩两类安全与一致性坑：**路径穿越 / 软链接逃逸**，以及**半写入脏文件被并发读者读到**。`LocalStorageDriver` 在驱动层内建了完整的纵深防御：

### 配置项（`LocalStorageDriverOptions`）

| 选项 | 类型 | 默认值 | 说明 |
|---|---|---|---|
| `root` | `string` | 必填 | 存储根目录（构造时自动 `path.resolve` 为绝对路径，可通过 `driver.root` 读取） |
| `name` | `string` | `"local"` | 驱动标识名（用于观测指标与错误诊断） |
| `cleanupEmptyDirs` | `boolean` | `false` | 删除对象后是否向上回收空父目录（严格停在 `root` 之内，绝不删除根目录） |
| `ensureRoot` | `boolean` | `true` | 写入或复制前若根目录不存在，是否自动递归创建 |
| `presign` | `(key, options?) => string \| Promise<string>` | `undefined` | 可选自定义签名 URL 回调（例如对接自建 HMAC 下载网关）；省略时调用 `presign()` 抛出 `StorageCapabilityError` |

### 四大内建保障（无需额外开关，始终开启）

1. **Key 语法校验 + 双重路径防护**：
   - 门面与驱动首先通过 `normalizeStorageKey()` 拦截空字符串、`\0` 与 ASCII 控制字符（`0x00`–`0x1F` / `0x7F`）、反斜杠 `\`、Windows 盘符（`C:`）、UNC 路径（`//server/share`）、`.` / `..` 路径段、`//` 空段与末尾 `/`。
   - `LocalStorageDriver` 随后执行词法 Containment 校验，并沿目录段逐级调用 `lstat()`；仅在遇到符号链接时调用 `realpath()` 检查真实目标是否仍在 `realRoot` 之内。
   - **软链接逃逸与悬空软链接防护**：读写/查询/删除/复制遇到指向 `root` 外部的软链接或悬空软链接时，无条件拒绝并抛出 `StorageKeyError`（`SXT7002`）；指向 `root` 内部的合法软链接可安全跟随，且 `list()` 内置目录环检测（`ancestors` 集合），越界或悬空软链接在 `list()` 阶段会被静默忽略，绝不泄露外部目录信息。
2. **原子写入（临时文件 + `rename`）**：
   - `put()` 与 `copy()` 先在真实父目录创建 `.sunx-tmp-<uuid>` 临时文件并写入完整内容（创建父目录后还会再次校验 `realpath` 防范并发软链替换），完成后原子 `rename()` 到目标路径；任何错误都会自动清理临时文件。
   - `list()` 自动忽略所有 `.sunx-tmp-` 前缀文件，确保在途写入不会暴露给业务。
3. **有序早停分页 `list()`**：
   - 若 `prefix` 包含目录段，直接定位到最深静态目录，跳过无关上层扫描；目录内按严格字典序排序，结合游标跳过、`delimiter` 目录折叠（自动忽略空目录）与 `limit` 达标即停，无需全树 `stat()`。
4. **零 sidecar 污染**：
   - `contentType` 按扩展名推断，`etag` 基于 `size` 与 `mtimeMs` 以 O(1) 计算，绝不在用户目录中写入隐藏元数据 sidecar 文件。

---

## 4. `S3StorageDriver` 生产配置、预签名直传与游标分页

`S3StorageDriver` 基于 Bun 1.4+ 原生 `Bun.S3Client`（C++/Zig 底层实现，零 AWS SDK 依赖），原生兼容 AWS S3、Cloudflare R2、MinIO、阿里云 OSS 与腾讯云 COS。

### 常见云厂商配置示例

```ts
import { S3StorageDriver } from "@sunx/storage";

// 1. Cloudflare R2（推荐生产调优参数）
export const r2Driver = new S3StorageDriver({
  name: "r2-uploads",
  bucket: "app-uploads",
  region: "auto",
  endpoint: "https://<account-id>.r2.cloudflarestorage.com",
  accessKeyId: process.env.R2_ACCESS_KEY_ID,
  secretAccessKey: process.env.R2_SECRET_ACCESS_KEY,
  partSize: 8 * 1024 * 1024,         // 流式分片上传单片大小（Bun 默认 5 MiB）
  queueSize: 4,                       // 分片并发上传数（Bun 默认 5）
  retry: 3,                           // 上传失败重试次数（Bun 默认 3）
  skipExistenceCheckOnDelete: true,   // 跳过删除前 HEAD 检查，请求数减半
});

// 2. MinIO / 自建兼容网关（Path-style）
export const minioDriver = new S3StorageDriver({
  name: "minio-local",
  bucket: "dev-assets",
  region: "us-east-1",
  endpoint: "http://127.0.0.1:9000",
  accessKeyId: process.env.MINIO_ROOT_USER,
  secretAccessKey: process.env.MINIO_ROOT_PASSWORD,
  virtualHostedStyle: false,
});

// 3. 阿里云 OSS（Virtual-hosted style）
export const ossDriver = new S3StorageDriver({
  name: "aliyun-oss",
  bucket: "my-prod-bucket",
  region: "oss-cn-hangzhou",
  endpoint: "https://oss-cn-hangzhou.aliyuncs.com",
  accessKeyId: process.env.OSS_ACCESS_KEY_ID,
  secretAccessKey: process.env.OSS_ACCESS_KEY_SECRET,
  virtualHostedStyle: true,
  storageClass: "STANDARD",
});
```

:::tip 两个高频生产调优细节

- **`skipExistenceCheckOnDelete` 权衡**：S3 协议对不存在的 Key 执行 `DELETE` 也会返回 `204`。默认 `skipExistenceCheckOnDelete: false` 会先发一次 `HEAD`（`exists()`）以准确返回对象删除前是否存在的布尔值；若批量清理场景不关心“原本是否存在”，设为 `true` 可将删除 RTT 与请求费用直接减半。
- **共享 `Bun.S3Client` 或离线单测桩**：可通过 `options.client` 注入外部 `Bun.S3Client` 或实现 `S3ClientLike` 的离线 Mock，此时 `driver.ownsClient === false`，驱动关闭时不会干扰外部客户端。

:::

### 预签名 URL 直传与限时下载（完整 `@sunx/http` Controller 示例）

对于数十 MB 以上的图片、视频或附件，最佳实践是让后端签发短时效预签名 URL，由浏览器/App **直接 `PUT` 到对象存储**，彻底解放应用服务器带宽与内存：

```ts
import { Injectable } from "@sunx/core";
import {
  Controller,
  Get,
  NotFoundError,
  Post,
  createSchemaAdapter,
  defineRouteSchemas,
  type Input,
} from "@sunx/http";
import { Storage, StorageManager } from "@sunx/storage";

const presignUploadSchema = defineRouteSchemas({
  body: createSchemaAdapter<{ filename: string; contentType: string }>((raw) => {
    const data = raw as Record<string, unknown>;
    if (typeof data?.filename !== "string" || typeof data?.contentType !== "string") {
      return { issues: [{ path: ["body"], message: "filename and contentType are required" }] };
    }
    return { value: { filename: data.filename, contentType: data.contentType } };
  }),
});

@Injectable(StorageManager)
@Controller("/api/uploads")
export class DirectUploadController {
  private readonly uploads: Storage;

  constructor(storageManager: StorageManager) {
    this.uploads = storageManager.disk("uploads");
  }

  /** 1. 签发 5 分钟有效的浏览器直传 PUT URL */
  @Post("/presign", presignUploadSchema)
  async createUploadUrl(input: Input<typeof presignUploadSchema>) {
    const { filename, contentType } = input.body;
    const ext = filename.includes(".") ? filename.slice(filename.lastIndexOf(".")).toLowerCase() : "";
    const key = `direct/${new Date().toISOString().slice(0, 10)}/${crypto.randomUUID()}${ext}`;

    const uploadUrl = await this.uploads.presign(key, {
      method: "PUT",
      expiresInSeconds: 300,
      contentType, // 绑定 Content-Type，防止客户端篡改文件类型
    });

    return {
      key,
      method: "PUT",
      uploadUrl,
      requiredHeaders: { "Content-Type": contentType },
      expiresInSeconds: 300,
    };
  }

  /** 2. 校验存在性后，签发 2 分钟有效的限时下载 GET URL */
  @Get("/:key/download-url")
  async createDownloadUrl(input: Input<{}, "/api/uploads/:key/download-url">) {
    const key = `direct/${input.params.key}`;
    const meta = await this.uploads.stat(key);
    if (!meta) throw new NotFoundError("Object does not exist.");

    const downloadUrl = await this.uploads.presign(key, {
      method: "GET",
      expiresInSeconds: 120,
      contentDisposition: `attachment; filename="${input.params.key}"`,
    });

    return {
      downloadUrl,
      size: meta.size,
      contentType: meta.contentType,
      expiresInSeconds: 120,
    };
  }
}
```

### 游标分页与目录折叠（`list()` & `listAll()`）

所有内置驱动的 `list()` 均与 S3 `ListObjectsV2` 语义对齐：支持 `prefix`、`delimiter`、`limit`（默认 `1000`）与 `cursor`，且 `Storage` 门面会自动剥离当前实例的命名空间前缀：

```ts
// 方式 1：手动游标分页 + 按 "/" 折叠子目录
let cursor: string | undefined;
do {
  const page = await storage.list({
    prefix: "invoices/2026/",
    delimiter: "/",
    limit: 100,
    cursor,
  });

  for (const dir of page.prefixes) {
    console.log("子目录前缀:", dir); // 例如 "invoices/2026/01/"
  }
  for (const obj of page.objects) {
    console.log("当前层级对象:", obj.key, obj.size);
  }
  cursor = page.truncated ? page.cursor : undefined;
} while (cursor);

// 方式 2：使用 listAll() AsyncIterable 自动跨页扫描
for await (const obj of storage.listAll({ prefix: "invoices/2026/", limit: 500 })) {
  console.log(obj.key, obj.etag);
}
```

---

## 5. 命名空间隔离、资源所有权与优雅停机

### 静态 `prefix` 与动态 `scope(prefix)`

- **静态 `prefix`**：在 `StorageOptions` 中声明（例如 `prefix: "reports"`），适合按业务域隔离同一存储桶。
- **动态 `scope(subPrefix)`**：零开销派生子视图（例如 `storage.scope(\`tenants/\${tenantId}\`)`），支持多层嵌套拼接；所有 `put` / `get` / `list` / `copy` / `move` / `delete` / `presign` 都被严格限制在子前缀边界内，返回给调用方的元数据 `key` 和 `list()` 结果均已自动剥离前缀。
- **长度边界**：`maxKeyLength`（默认 `1024` UTF-8 字节）约束的是**拼接完整命名空间前缀后的物理 Key 总长度**；`allowLeadingSlash`（默认 `true`）允许自动去除单个前导 `/`。

### 资源所有权与生命周期规则

`Storage` 与 `StorageManager` 均实现了 `@sunx/core` 的 `OnApplicationShutdown`、`OnModuleDestroy`、`Disposable`（`dispose()`）以及标准 `AsyncDisposable`（`[Symbol.asyncDispose]()`），所有关闭入口均保持**幂等**：

| 场景 | `ownsDriver` / 所有权规则 | 调用 `close()` 时的行为 |
|---|---|---|
| `createStorage()`（未传 `driver`） | 默认 `ownsDriver: true` | 关闭并释放内部自动创建的 `MemoryStorageDriver` |
| `createStorage({ driver })`（传入外部驱动） | 默认 `ownsDriver: false` | 仅标记 `Storage` 为 `closed`，**不会**关闭外部驱动；如需托管关闭请显式设置 `ownsDriver: true` |
| `storage.scope("tenants/t1")`（子视图） | 恒为 `ownsDriver: false` | 关闭子视图**只失效该子视图**，不影响根 `Storage` 或其他租户视图；反之，关闭根 `Storage` 会使所有子视图立即进入 `closed` 状态 |
| `StorageManager` 配置表中的 `StorageOptions` 项 | 由管理器创建并拥有 | `manager.close()` 会依次关闭所有受管磁盘（若有多个磁盘关闭失败，合并抛出 `AggregateError`） |
| `StorageManager` 配置表中直接传入已构造的 `Storage` 实例 | 外部拥有 | `manager.close()` **不代为关闭**该外部 `Storage` 实例 |

:::warning 关闭后保护

对已关闭的 `Storage`、子视图或 `StorageManager`（例如调用 `manager.disk()` 或 `storage.get()`）继续发起任何操作，都会立即同步/异步抛出 `StorageClosedError`（`SXT7007`），避免停机阶段出现悬挂写入。

:::

---

## 6. 完整错误码参考（`STORAGE_ERROR_CODES`）

所有错误均继承自 `StorageError` 并携带稳定 `code`（`SXT7xxx`）。业务代码与全局 `ErrorFilter` 应按 `error.code` 或 `instanceof` 分流，不要解析 `error.message` 文本：

| 错误码 | 错误类 | 附加字段 | 典型触发场景 | 建议处理方式 |
|---|---|---|---|---|
| `SXT7000` | `StorageError` | `cause?` | 存储错误基类；`getJson()` 解析非法 JSON 时也会抛出此错误（`cause` 为 `SyntaxError`） | 兜底按 500 或数据损坏告警处理 |
| `SXT7001` | `StorageConfigurationError` | `cause?` | 配置项、磁盘名、`StorageRange`、`list` 参数、`presign` 方法或驱动对象不合法 | 启动期快速失败（Fail-Fast）或修正调用参数 |
| `SXT7002` | `StorageKeyError` | `cause?` | Key / 前缀为空、含控制字符 / `\` / `..` / 盘符 / UNC、超长，或触发本地软链接逃逸 | 视为非法用户输入，映射为 HTTP `400 Bad Request` |
| `SXT7003` | `StorageNotFoundError` | `key` | `getOrThrow()`、`copy()` 或 `move()` 找不到源对象 | 映射为 HTTP `404 Not Found` |
| `SXT7004` | `StorageDriverError` | `operation`、`driver`、`cause?` | 底层驱动 I/O 错误、磁盘满、S3 网络超时或权限异常 | 记录结构化日志（含 `cause`），结合重试/熔断或返回 `502`/`503` |
| `SXT7005` | `StorageCapabilityError` | `capability`、`driver` | 调用了驱动不支持的能力（例如未配置 `presign` 的本地/内存/加密驱动） | 降级为服务端流式代理下载，或检查磁盘配置 |
| `SXT7006` | `StorageSizeLimitError` | `maxBytes`、`actualBytes?` | 超出 `StorageOptions.maxObjectSize`，或 `MemoryStorageDriver` 的 `maxBytes` / `maxObjects` | 映射为 HTTP `413 Payload Too Large` 或 `400` |
| `SXT7007` | `StorageClosedError` | `cause?` | 在已关闭的 `Storage`、子视图或 `StorageManager` 上执行操作 | 停机排水阶段返回 `503 Service Unavailable` |

---

## 下一步

需要接入自建数据库/HTTP 存储后端、给任意驱动叠加透明加密装饰器，或者对接 Prometheus/OpenTelemetry 指标与契约测试？继续阅读 **[自定义驱动与扩展开发](./custom-extensions)**。
