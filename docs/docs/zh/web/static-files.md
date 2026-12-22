# 静态文件

Sunx 提供按需安装的零依赖独立包 **`@sunxjs/http-static`**（`serveStatic`），基于 **Bun 原生 `Bun.file()`**（操作系统级 `sendfile` 零拷贝、零 JS 缓冲区复制）直接从磁盘托管静态文件与单页应用（SPA），并保留零 `Promise` 同步快速路径；你也可以在自定义控制器路由中直接返回 `Bun.file()`。

## 0. 开箱即用：`@sunxjs/http-static`

```bash
bun add @sunxjs/http-static
```

```ts
import { HttpModule } from "@sunxjs/http";
import { serveStatic } from "@sunxjs/http-static";

HttpModule.forRoot({
  middleware: [
    serveStatic({
      root: "./public",
      spa: true,          // 未命中扩展名资源时自动回退 index.html
      dotfiles: "ignore", // 默认忽略隐藏文件；"deny" 直接返回 403
      maxAge: 3600,
    }),
  ],
});
```

`serveStatic()` 开箱内置路径穿越与反斜杠穿越防护、符号链接逃逸阻断（`followSymlinks: false`）、轻量 `ETag` / `Last-Modified` `304` 协商、`HEAD` 与 `Range`（`206` / `416`）分片流式响应。若需要在业务控制器中细粒度定制鉴权下载逻辑，可参考下方手动实现模式。

## 1. 基础静态文件托管（`Bun.file()` + 路径穿越防护）

通过通配符路由 `@Get("/*")` 接收相对路径，结合 `node:path` 规范化路径并严格校验目录边界，防止 `../` 路径穿越读取系统敏感文件：

```ts
import { resolve, sep } from "node:path";
import { Controller, Get, NotFoundError, type HttpContext } from "@sunxjs/http";

const PUBLIC_ROOT = resolve(process.cwd(), "public");

@Controller("/static")
export class StaticFilesController {
  @Get("/*")
  async serve(ctx: HttpContext) {
    // 截取 /static/ 之后的相对路径并做 URL 解码
    const urlPath = new URL(ctx.request.url).pathname;
    const rawRel = urlPath.replace(/^\/static\/?/, "");
    let decoded: string;
    try {
      decoded = decodeURIComponent(rawRel);
    } catch {
      throw new NotFoundError("File not found.");
    }

    // 默认首页回退
    const relPath = decoded === "" ? "index.html" : decoded;

    // 拒绝空字节与隐藏文件（如 .env、.git）
    if (relPath.includes("\0") || relPath.split("/").some((seg) => seg.startsWith("."))) {
      throw new NotFoundError("File not found.");
    }

    // 严格目录边界检查，防止路径穿越
    const fullPath = resolve(PUBLIC_ROOT, relPath);
    if (fullPath !== PUBLIC_ROOT && !fullPath.startsWith(`${PUBLIC_ROOT}${sep}`)) {
      throw new NotFoundError("File not found.");
    }

    const file = Bun.file(fullPath);
    if (!(await file.exists())) {
      throw new NotFoundError("File not found.");
    }

    return new Response(file, {
      headers: {
        "Content-Type": file.type || "application/octet-stream",
        "Cache-Control": "public, max-age=3600",
      },
    });
  }
}
```

:::warning 生产环境软链接注意

`path.resolve()` 仅消除词法上的 `..` 与 `.`，无法拦截目录内的符号链接（Symlink）逃逸。若静态目录可能包含用户写入的文件或外部软链接，请先使用 `realpath()` 校验真实路径是否仍位于 `PUBLIC_ROOT` 内，或直接通过 [`@sunxjs/storage`](/infra/storage) 的 `LocalStorageDriver`（内建防软链接逃逸）读取对象。

:::

## 2. 缓存与协商缓存（`Cache-Control` & `ETag`）

针对带哈希指印的前端构建产物（如 `/assets/app.8f1a2c.js`），建议设置长期不可变缓存；针对 `index.html` 或可变资源，可使用弱/强 `ETag` 返回 `304 Not Modified`：

```ts
const stat = await file.stat();
const etagValue = `W/"${stat.size.toString(16)}-${Math.floor(stat.mtimeMs).toString(16)}"`;

if (ctx.headers.get("if-none-match") === etagValue) {
  return new Response(null, {
    status: 304,
    headers: {
      ETag: etagValue,
      "Cache-Control": "public, max-age=0, must-revalidate",
    },
  });
}

return new Response(file, {
  headers: {
    "Content-Type": file.type || "application/octet-stream",
    ETag: etagValue,
    "Cache-Control": relPath.startsWith("assets/")
      ? "public, max-age=31536000, immutable"
      : "public, max-age=0, must-revalidate",
  },
});
```

:::tip 避免在静态大文件上挂载 `etag()` 中间件

`@sunxjs/http-etag` 的 `etag()` 中间件会读取并哈希响应体字节，适合 JSON/HTML 等动态小响应；对静态大文件直接基于 `stat.size` 与 `stat.mtimeMs` 生成轻量 `ETag`，可避免无谓的全文件读取与内存占用。

:::

## 3. 附件下载与 SPA 路由回退

### 强制浏览器下载（`Content-Disposition`）

返回用户导出的文件或报表时，添加 `Content-Disposition: attachment` 并附带 `X-Content-Type-Options: nosniff`：

```ts
return new Response(file, {
  headers: {
    "Content-Type": file.type || "application/octet-stream",
    "Content-Disposition": `attachment; filename="report.pdf"`,
    "X-Content-Type-Options": "nosniff",
  },
});
```

### 单页应用（SPA）回退

如果将前端 SPA 的 `dist` 目录与 API 同进程托管，可在未命中 API 路由与具体静态文件时（且请求不带文件扩展名）回退返回 `dist/index.html`：

```ts
const hasExtension = /\.[^/]+$/.test(relPath);
if (!(await file.exists()) && !hasExtension) {
  return new Response(Bun.file(resolve(PUBLIC_ROOT, "index.html")), {
    headers: {
      "Content-Type": "text/html; charset=utf-8",
      "Cache-Control": "no-cache",
    },
  });
}
```

## 4. 生产部署选型建议

| 场景 | 推荐方案 |
|---|---|
| 公共前端资源（JS / CSS / 图片 / 字体） | 前置 **CDN / Nginx / Cloudflare** 直接托管，释放 Bun API 进程 I/O 与带宽 |
| 用户上传的私有文件（需鉴权下载） | 使用 [`@sunxjs/storage`](/infra/storage)（`LocalStorageDriver` 或 `S3StorageDriver`）流式输出或签发预签名 URL |
| 内部管理后台、CLI 工具、单容器轻量部署 | 使用本页的 `Bun.file()` 控制器路由同进程托管 |

## 下一步

- 处理用户普通与流式文件上传：[文件上传](/web/file-upload)
- 了解 `@sunxjs/http` 路由匹配与响应辅助函数：[控制器、路由与响应](/web/controllers-and-routing)
- 使用对象存储做多租户隔离与安全下载：[对象存储生产指南](/infra/storage/production-guide)
