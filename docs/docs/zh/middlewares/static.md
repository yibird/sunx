# 静态文件 (`@sunxjs/http-static`)

`@sunxjs/http-static` 通过 `Bun.file()` 直接从磁盘托管静态文件与单页应用（操作系统级 `sendfile` 零拷贝，零 JS 缓冲区复制），内置目录穿越/反斜杠穿越/点文件/符号链接逃逸防护、`ETag` 与 `Last-Modified` `304` 协商、`Range`（`206`/`416`）与 SPA History 回退。同时导出兼容别名 `staticFiles`。

标记 `sync: true`：命中或透传均保留零 `Promise` 同步快速路径。更多说明可参阅 [静态文件指南](/web/static-files)。

## 安装

```bash
bun add @sunxjs/http-static
```

## API

### `serveStatic(options: StaticOptions): HttpMiddleware`

| 选项 | 类型 | 默认值 | 说明 |
| --- | --- | --- | --- |
| `root` | `string`（必填） | — | 磁盘静态资源根目录 |
| `prefix` | `string` | `"/"` | 挂载 URL 路径前缀 |
| `index` | `string \| readonly string[] \| false` | `"index.html"` | 目录默认索引文件；传 `false` 禁用 |
| `spa` | `boolean \| string` | `false` | SPA History 路由回退（`true` 回退至 `index.html`） |
| `dotfiles` | `"ignore" \| "deny" \| "allow"` | `"ignore"` | 点文件（如 `.env`、`.git`）访问策略 |
| `followSymlinks` | `boolean` | `false` | 是否允许跟随符号链接（默认拒绝防越权逃逸） |
| `etag` | `boolean` | `true` | 是否输出弱 `ETag` 并响应 `If-None-Match` → `304` |
| `lastModified` | `boolean` | `true` | 是否输出 `Last-Modified` 并响应 `If-Modified-Since` → `304` |
| `maxAge` | `number` | `0` | `Cache-Control` `max-age` 秒数 |
| `immutable` | `boolean` | `false` | `maxAge > 0` 时是否附加 `immutable` |
| `cacheControl` | `string \| ((relPath, ctx) => string \| undefined)` | 随 `maxAge` | 自定义 `Cache-Control` 字符串或动态回调 |
| `headers` | `Readonly<Record<string, string>>` | `undefined` | 附加到所有静态响应的自定义响应头 |
| `fallthrough` | `boolean` | `true` | 未命中文件时是否继续执行下游中间件/路由 |

## 具体例子

### 基础：托管静态资源目录

```ts
import { HttpModule } from "@sunxjs/http";
import { serveStatic } from "@sunxjs/http-static";

export const http = HttpModule.forRoot({
  middleware: [
    serveStatic({
      root: "./public",
      prefix: "/assets",
      maxAge: 31_536_000,
      immutable: true,
    }),
  ],
});
```

### 进阶：托管单页应用（SPA）并差异化设置缓存策略

```ts
import { HttpModule } from "@sunxjs/http";
import { serveStatic } from "@sunxjs/http-static";

export const http = HttpModule.forRoot({
  middleware: [
    serveStatic({
      root: "./dist/web",
      spa: true,
      dotfiles: "deny",
      cacheControl: (relPath) =>
        relPath.endsWith(".html")
          ? "no-cache"
          : "public, max-age=31536000, immutable",
    }),
  ],
});
```
