# 文件上传

`@sunxjs/http` 基于 Bun 原生 Web 标准 API（`FormData`、`File`、`Blob`、`ReadableStream`）处理文件上传，不引入第三方解析器依赖。针对不同文件体积与内存预算，提供两种上传模式：

| 模式 | 适用场景 | 内存特征 | 关键 API |
|---|---|---|---|
| **普通上传（`multipart/form-data`）** | 头像、图片、PDF 等中小文件（通常 ≤ 20 MB），同时携带表单字段 | 解析 `FormData` 后读取 `File` | `defineRouteSchemas({ body, limits })` |
| **流式上传（Streaming）** | 视频、压缩包、日志导出等大文件，或高并发低内存场景 | 逐块消费 `ReadableStream`，无需整包读入内存 | `file.stream()` 或 `ctx.request.body` |

## 1. 普通上传（`multipart/form-data`）

在路由声明中配置 `body` Schema 与 `limits`（类型 `MultipartLimits`），`@sunxjs/http` 会在进入处理器前自动调用 `formData()` 并强制校验文件数量、单文件体积与 MIME 类型白名单：

```ts
export interface MultipartLimits {
  /** 单个文件允许的最大字节数（超限抛出 413 Content Too Large） */
  readonly maxFileSize?: number;
  /** 单次请求允许上传的最大文件数量（超限抛出 413 Content Too Large） */
  readonly maxFiles?: number;
  /** 允许的 MIME 类型白名单，支持精确值或通配符（如 "image/*"、"*/*"）；不匹配抛出 415 Unsupported Media Type */
  readonly allowedMimeTypes?: readonly string[];
}
```

### 单文件与表单字段示例

```ts
import {
  Controller,
  Post,
  createSchemaAdapter,
  defineRouteSchemas,
  type RouteContext,
} from "@sunxjs/http";

const avatarUploadSchema = defineRouteSchemas({
  body: createSchemaAdapter<{ file: File; alt?: string }>((raw) => {
    const data = raw as Record<string, unknown>;
    const file = data?.file;
    if (!(file instanceof File)) {
      return { issues: [{ path: ["file"], message: "Expected multipart file field 'file'" }] };
    }
    const alt = typeof data.alt === "string" ? data.alt : undefined;
    return { value: { file, alt } };
  }),
  limits: {
    maxFiles: 1,
    maxFileSize: 5 * 1024 * 1024, // 5 MB，超限返回 413
    allowedMimeTypes: ["image/png", "image/jpeg", "image/webp"], // 不匹配返回 415
  },
});

@Controller("/uploads")
export class UploadController {
  @Post("/avatar", avatarUploadSchema)
  async uploadAvatar(ctx: RouteContext<typeof avatarUploadSchema>) {
    const { file, alt } = ctx.body;
    const ext = file.name.includes(".") ? file.name.slice(file.name.lastIndexOf(".")).toLowerCase() : "";
    const filename = `${crypto.randomUUID()}${ext}`;

    // 使用 Bun 原生写入磁盘（确保目标目录已存在）
    await Bun.write(`./uploads/${filename}`, file);

    return {
      filename,
      originalName: file.name,
      size: file.size,
      contentType: file.type,
      alt,
    };
  }
}
```

:::info 多文件字段与 `limits` 校验时机

- 当客户端对同一个表单键上传多个文件时，`ctx.body[field]` 会被折叠为数组；校验器会遍历 `FormData` 中的每一个 `Blob` 条目累计文件数并逐个检查 `maxFileSize` 与 `allowedMimeTypes`。
- `limits` 参数必须合法（`maxFileSize` 须为正整数 `> 0`，`maxFiles` 须为非负整数 `>= 0`），非法配置会在控制器装饰期直接抛出 `HttpDefinitionError`。
- 默认情况下，校验层直接消费 `req` 以避免内存拷贝；如果处理器内还需要再次读取原始请求体，请在路由声明中显式添加 `preserveRawBody: true`。

:::

### 配合 `application/octet-stream` 与 `bodyLimit()`

- 当客户端以 `Content-Type: application/octet-stream` 发送原始二进制请求体并声明了 `body` Schema 时，`ctx.body` 会被解码为 `Uint8Array`。
- 你可以在非流式上传路由或全局管线挂载 `bodyLimit({ maxBytes })` 中间件，依据 `Content-Length` 快速拦截超大请求并返回 `413`。

```ts
import { bodyLimit } from "@sunxjs/http-body-limit";

app.use(bodyLimit({ maxBytes: 10 * 1024 * 1024 }));
```

## 2. 流式上传（Streaming）

对于大文件上传，应避免把整包缓冲进内存（例如 `await req.arrayBuffer()` 或全量校验 `body`）。根据客户端发送协议，有两种常见流式模式：

### 模式 A：直接流式消费原始请求体（真·边收边写）

**不声明 `body` Schema**，让请求直接以 `ReadableStream<Uint8Array>` 形态进入处理器，一边读取分块一边计数并写入目标文件或对象存储：

```ts
import { Controller, HttpError, HttpStatus, Post, type HttpContext } from "@sunxjs/http";

const MAX_STREAM_BYTES = 100 * 1024 * 1024; // 100 MB

@Controller("/uploads")
export class StreamUploadController {
  @Post("/raw", { timeout: 120_000 })
  async uploadRaw(ctx: HttpContext) {
    const body = ctx.request.body;
    if (!body) {
      throw new HttpError(HttpStatus.BAD_REQUEST, "Request body is required.");
    }

    const filename = `${crypto.randomUUID()}.bin`;
    const file = Bun.file(`./uploads/${filename}`);
    const writer = file.writer();
    const reader = body.getReader();

    let totalBytes = 0;

    // 监听客户端断连或路由超时，主动取消上游读取
    const unsubscribe = ctx.onAbort(() => {
      void reader.cancel().catch(() => undefined);
    });

    try {
      while (true) {
        const { done, value } = await reader.read();
        if (done) break;

        totalBytes += value.byteLength;
        if (totalBytes > MAX_STREAM_BYTES) {
          await reader.cancel();
          throw new HttpError(
            HttpStatus.CONTENT_TOO_LARGE,
            `Upload exceeds maximum size of ${MAX_STREAM_BYTES} bytes.`,
          );
        }

        writer.write(value);
      }

      await writer.end();
      return { filename, size: totalBytes };
    } catch (err) {
      await writer.end().catch(() => undefined);
      // 异常或超限时清理不完整文件
      await file.delete().catch(() => undefined);
      throw err;
    } finally {
      unsubscribe();
    }
  }
}
```

:::warning 流式路由勿前置 `bodyLimit()`

当请求使用 `Transfer-Encoding: chunked`（无固定 `Content-Length`）时，`bodyLimit()` 会调用 `ctx.request.clone().body` 预扫描整条流，从而破坏“零额外缓冲”与边收边写的优势。大文件流式上传路由应跳过 `bodyLimit()`，改为在流式循环中逐块累计字节数（或直接交给 `@sunxjs/storage` 的 `maxObjectSize` 护航）。

:::

### 模式 B：`multipart/form-data` 中的 `File.stream()` 写入对象存储

如果上传协议必须是 `multipart/form-data`（例如前端 `<form>` 或携带元数据字段），可以在通过 `limits` 校验后直接调用 `file.stream()`，将其透传给 [`@sunxjs/storage`](/infra/storage) 的流式 `put()` 方法（推荐用于生产环境）：

```ts
const metadata = await tenantDisk.put(objectKey, file.stream(), {
  contentType: file.type || undefined,
  customMetadata: { originalName: file.name },
});
```

结合 `@sunxjs/storage` 配置的 `maxObjectSize`，写入期间同样会逐块计数并在超限时立即取消上游流、抛出 `StorageSizeLimitError`。完整生产级控制器示例（含租户隔离与下载）见 [对象存储生产指南](/infra/storage/production-guide)。

## 3. 安全与可靠性建议

- **永远不要信任客户端文件名**：使用 `crypto.randomUUID()` 生成存储键名，原文件名仅存入数据库或对象元数据；切勿直接将 `file.name` 拼入磁盘路径，以防路径穿越。
- **同时校验大小、数量与类型**：`limits.allowedMimeTypes` 仅校验请求头声明的 MIME，敏感场景应在落盘或入库前校验文件头魔数（Magic Bytes）。
- **合理设置超时与取消**：若配置了全局或 Controller 超时，大文件上传路由可通过 `{ timeout: 120_000 }`（或 `{ timeout: 0 }`）单独覆盖，并使用 `ctx.signal` / `ctx.onAbort()` 及时中止下游写入与清理临时文件（详见 [请求取消](/web/cancellation) 与 [请求超时](/web/timeouts)）。

## 下一步

- 托管已上传的本地资源或前端构建产物：[静态文件](/web/static-files)
- 深入理解请求体校验与 `defineRouteSchemas`：[类型安全输入校验](/web/validation)
- 生产级流式上传、S3 与本地原子写入：[对象存储生产指南](/infra/storage/production-guide)
