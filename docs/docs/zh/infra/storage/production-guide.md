---
title: 多磁盘与生产实践
---

# 多磁盘与生产实践

把对象存储推向生产环境，真正决定系统稳定性的往往不是基础的 `put` / `get`，而是这六个工程议题：多磁盘如何分层隔离？大文件如何端到端流式传输并支持 HTTP 206 Range 播放？如何靠 `maxObjectSize` 防止不可信上传流打爆内存？如何让浏览器预签名直传 S3/R2 解放应用带宽？百万级对象如何低开销分页？进程退出时如何按所有权优雅释放资源？

---

## 1. 多磁盘分盘与租户沙箱架构

生产应用通常按**公开性、成本与生命周期**拆分多个命名磁盘，并配合 `prefix` 与 `scope()` 实现租户级隔离：

| 磁盘名 | 推荐驱动 | 命名空间与限制 | 典型用途 |
| --- | --- | --- | --- |
| `public`（默认盘） | `S3StorageDriver`（R2 / OSS + CDN） | `acl: "public-read"`，`maxObjectSize: 10 MiB` | 用户头像、公开商品图、静态资源 |
| `private` | `S3StorageDriver`（私有桶） | `defaultPresignExpiresInSeconds: 300` | 合同、发票、合规归档（仅通过短时效预签名访问） |
| `scratch` | `LocalStorageDriver`（本地高速卷） | `cleanupEmptyDirs: true`，`ownsDriver: true` | 视频转码、报表拼接等短生命周期临时文件 |

- **静态 `prefix`**：在 `StorageOptions` 中声明（如 `prefix: "reports"`），让多个业务域安全共享同一个存储桶。
- **动态 `scope(subPrefix)`**：零开销派生租户或用户沙箱视图（如 `disk.scope(\`tenants/\${tenantId}\`)`），支持多层嵌套；读写、列举与预签名都被锁定在该子前缀内，返回元数据自动剥离前缀还原为逻辑 Key。

---

## 2. 大文件流式读写与 HTTP 206 Range 播放

### 端到端零全量缓冲

- `Storage.put()` 直接接收 Web 标准 `ReadableStream<Uint8Array>`：`LocalStorageDriver` 逐块写入 `.sunx-tmp-<uuid>` 后原子 `rename`；`S3StorageDriver` 走 `file.writer()` 并发分片上传并在失败时显式中止分片。
- `Storage.get()` 与 `Storage.getStream()` 直接返回 `ReadableStream<Uint8Array>`，可直接交给 `new Response(stream)` 流式响应客户端。

### 半开区间 `Range` 字节切片

`get()`、`getOrThrow()`、`getBytes()`、`getText()` 与 `getStream()` 均支持 `options.range: { start, end? }`：

- **`start` 包含（从 `0` 开始），`end` 不包含**（与 `Blob.slice` 一致）；省略 `end` 读至末尾。
- HTTP 请求头 `Range: bytes=0-99` 是**闭区间**，转换到 `StorageRange` 时需将末尾加一：`{ start: 0, end: 100 }`。
- 当 `start >= size` 或 `start === end` 时，所有内置驱动均直接返回 0 字节空流，不会触发 S3 `416 InvalidRange`。

### 生产示例：HTTP 206 视频 / 大文件断点续传端点

```ts
import { Injectable } from "@sunxjs/core";
import { Controller, Get, NotFoundError, type RouteContext } from "@sunxjs/http";
import { Storage } from "@sunxjs/storage";

@Injectable(Storage)
@Controller("/media")
export class MediaStreamController {
  constructor(private readonly storage: Storage) {}

  @Get("/:key")
  async streamMedia(ctx: RouteContext<"/media/:key">) {
    const key = `videos/${ctx.params.key}`;
    // 先调用 stat() 获取跨驱动一致的权威总字节大小（对 S3 尤为关键）
    const meta = await this.storage.stat(key);
    if (!meta) throw new NotFoundError("Media object not found.");

    const rangeHeader = ctx.headers.get("range");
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

    // 解析标准 HTTP Range: bytes=<start>-<end?>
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

    // HTTP 闭区间 [start, inclusiveEnd] -> StorageRange 半开区间 [start, inclusiveEnd + 1)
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

## 3. 流式体积上限保护（`maxObjectSize`）与 Multipart 上传

对不可信上传流，仅靠 HTTP `Content-Length` 头并不安全（分块传输可能省略或伪造长度）。配置 `StorageOptions.maxObjectSize` 后，门面会在每条写入路径强制护航：

- **已知大小输入**（`string`、`Uint8Array`、`ArrayBuffer`、`ArrayBufferView`、`Blob`）：在调用底层驱动前即刻拦截并抛出 `StorageSizeLimitError`。
- **流式输入**（`ReadableStream<Uint8Array>`）：自动包裹逐块计数的透传流；累计字节一旦超限，**立即取消上游流**并抛出 `StorageSizeLimitError`，全程无需将文件缓冲进内存。
- **`copy()` 与 `move()` 同步受保护**：原生 `copy()` 前会先 `stat()` 预检源对象大小；回退流式复制路径同时预检元数据并对复制流逐块计数。

### 生产示例：`@sunxjs/http` Multipart 流式上传与下载

结合 [`@sunxjs/http`](/web/validation) 的 `limits`（单文件大小与 MIME 白名单）与 `Storage` 的 `scope()` + `maxObjectSize`，直接将 `file.stream()` 流式写入存储驱动：

```ts
import { Injectable } from "@sunxjs/core";
import {
  BadRequestError,
  Controller,
  Get,
  NotFoundError,
  Post,
  createSchemaAdapter,
  defineRouteSchemas,
  type RouteContext,
} from "@sunxjs/http";
import { Storage, StorageManager, StorageSizeLimitError } from "@sunxjs/storage";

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
  async upload(ctx: RouteContext<typeof uploadSchema>) {
    const { tenantId } = ctx.params;
    const { file } = ctx.body;
    const ext = file.name.includes(".")
      ? file.name.slice(file.name.lastIndexOf(".")).toLowerCase()
      : "";
    const objectKey = `${crypto.randomUUID()}${ext}`;

    // 绑定租户沙箱视图，直接将 File.stream() 流式写入底层驱动
    const tenantDisk = this.uploads.scope(`tenants/${tenantId}`);
    try {
      const metadata = await tenantDisk.put(objectKey, file.stream(), {
        contentType: file.type || undefined,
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
  async download(ctx: RouteContext<"/tenants/:tenantId/files/:key">) {
    const tenantDisk = this.uploads.scope(`tenants/${ctx.params.tenantId}`);
    const meta = await tenantDisk.stat(ctx.params.key);
    if (!meta) throw new NotFoundError("File not found.");

    const obj = await tenantDisk.getOrThrow(ctx.params.key);
    return new Response(obj.body, {
      headers: {
        "Content-Type": meta.contentType ?? "application/octet-stream",
        "Content-Length": String(meta.size),
        ...(meta.etag ? { ETag: meta.etag } : {}),
      },
    });
  }
}
```

:::tip 跨驱动自定义元数据提示

上面的上传示例省略了 `customMetadata`，因此同一份代码可以直接在 `MemoryStorageDriver`、`LocalStorageDriver` 与 `S3StorageDriver` 之间无缝切换；如果该磁盘固定使用 `LocalStorageDriver` 或 `MemoryStorageDriver`，也可以传入 `customMetadata: { originalName: file.name }`。

:::

---

## 4. 预签名 URL 直传与限时下载

对于几十 MB 以上的视频、压缩包或高频用户上传，最佳实践是后端签发短时效预签名 URL，让客户端**直接 `PUT` 到 S3 / R2 / OSS**，彻底解放应用服务器带宽与内存：

```ts
import { Injectable } from "@sunxjs/core";
import {
  Controller,
  Get,
  NotFoundError,
  Post,
  createSchemaAdapter,
  defineRouteSchemas,
  type RouteContext,
} from "@sunxjs/http";
import { Storage, StorageManager } from "@sunxjs/storage";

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

  /** 1. 签发 5 分钟有效的客户端直传 PUT URL */
  @Post("/presign", presignUploadSchema)
  async createUploadUrl(ctx: RouteContext<typeof presignUploadSchema>) {
    const { filename, contentType } = ctx.body;
    const ext = filename.includes(".")
      ? filename.slice(filename.lastIndexOf(".")).toLowerCase()
      : "";
    const key = `direct/${new Date().toISOString().slice(0, 10)}/${crypto.randomUUID()}${ext}`;

    const uploadUrl = await this.uploads.presign(key, {
      method: "PUT",
      expiresInSeconds: 300,
      contentType, // 绑定签名 Content-Type，防止上传阶段篡改 MIME 类型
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
  async createDownloadUrl(ctx: RouteContext<"/api/uploads/:key/download-url">) {
    const key = `direct/${ctx.params.key}`;
    const meta = await this.uploads.stat(key);
    if (!meta) throw new NotFoundError("Object does not exist.");

    const downloadUrl = await this.uploads.presign(key, {
      method: "GET",
      expiresInSeconds: 120,
      contentDisposition: `attachment; filename="${ctx.params.key}"`,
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

---

## 5. 海量对象游标分页与目录折叠

所有内置驱动的 `list()` 均对齐 S3 `ListObjectsV2` 语义（严格 UTF-16 字典序、`prefix`、`delimiter`、`limit` 默认 `1000`、`cursor`），且 `Storage` 门面会自动剥离当前实例的命名空间前缀：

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

// 方式 2：使用 listAll() AsyncIterable 自动跨页扫描，适合后台归档与清理任务
for await (const obj of storage.listAll({ prefix: "invoices/2026/", limit: 500 })) {
  console.log(obj.key, obj.etag);
}
```

---

## 6. 资源所有权与优雅停机

`Storage` 与 `StorageManager` 均实现 `OnApplicationShutdown`、`OnModuleDestroy`、`Disposable` 与标准 `AsyncDisposable`，所有关闭方法均**幂等**：

| 创建方式 | 所有权规则 | 调用 `close()` 时的行为 |
| --- | --- | --- |
| `createStorage()`（未传 `driver`） | 默认 `ownsDriver: true` | 关闭内部自动创建的 `MemoryStorageDriver` |
| `createStorage({ driver })`（传入外部驱动） | 默认 `ownsDriver: false` | 仅标记 `Storage` 为 `closed`，**不关闭**外部驱动；如需托管关闭请显式传 `ownsDriver: true` |
| `storage.scope("tenants/t1")`（子视图） | 恒为 `ownsDriver: false` | 关闭子视图**只失效该子视图**，不影响父实例与兄弟视图；关闭根 `Storage` 则所有子视图立即进入 `closed` 状态 |
| `StorageManager` 中的 `StorageOptions` 项 | 由管理器创建并拥有 | `manager.close()` 依次关闭所有受管磁盘；若多个磁盘关闭异常，汇总抛出 `AggregateError` |
| `StorageManager` 中直接传入已构造的 `Storage` 实例 | 外部拥有 | `manager.close()` **不代为关闭**该外部 `Storage` 实例 |

:::warning 关闭后保护

对已关闭的 `Storage`、子视图或 `StorageManager`（例如调用 `manager.disk()`、`manager.default` 或 `storage.put()`）继续发起任何操作，都会立即抛出 `StorageClosedError`，避免停机排水阶段发生悬挂写入。

:::

---

## 下一步

- 需要从零开发自定义驱动、用装饰器给任意驱动叠加透明加密、接入自定义 `StorageObserver` 或查阅完整的 8 类 `StorageError` 体系：继续阅读 **[自定义驱动、可观测与错误](/infra/storage/custom-extensions)**。
- 使用官方契约测试套件验收自定义驱动：阅读 **[契约测试](/infra/storage/testing)**。
