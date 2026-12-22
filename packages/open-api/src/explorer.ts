import { errorMessage } from "@sunxjs/core/internal";
import { OpenApiError } from "./errors.ts";
import { joinRoutePrefix } from "./options/mount.ts";
import { type DocsAuthorize, type ResolvedOpenApiOptions } from "./options/types.ts";
import type { DocsRenderer } from "./renderer.ts";
import type { GeneratedDocument, OpenApiDocument } from "./types.ts";

const notFound = (): Response =>
  new Response("Not Found", {
    status: 404,
    headers: { "content-type": "text/plain; charset=utf-8" },
  });

/**
 * 清理渲染异常消息中的宿主机文件系统路径与多余堆栈行，
 * 既保留对开发者的可读诊断信息（如可选 peer 缺失提示），又避免向客户端泄露服务器内部目录结构。
 */
const sanitizeErrorMessage = (error: unknown): string => {
  const raw = errorMessage(error);
  const firstLine = raw.split(/\r?\n/, 1)[0] ?? "";
  const redacted = firstLine
    .replace(/file:\/\/\/[^\s'"<>]+/gi, "<path>")
    .replace(/[A-Za-z]:[\\/][^\s'"<>]+/g, "<path>")
    .replace(/(?<![A-Za-z0-9_@:./-])\/(?:[^/\s'"<>]+\/)+[^/\s'"<>]*/g, "<path>");
  return redacted.length > 500 ? `${redacted.slice(0, 500)}…` : redacted;
};

/** 渲染器不可用时返回 500 降级页，同时引导访问仍然可用的 JSON 文档地址。 */
const errorPage = (error: unknown, jsonHref: string): Response => {
  const message = sanitizeErrorMessage(error);
  const html =
    '<!doctype html><html lang="en"><head><meta charset="utf-8">' +
    '<meta name="viewport" content="width=device-width, initial-scale=1">' +
    "<title>OpenAPI explorer unavailable</title>" +
    "<style>body{font:15px/1.6 ui-sans-serif,system-ui,sans-serif;margin:0;padding:3rem 1.5rem;}" +
    "pre{white-space:pre-wrap;background:#f5f5f5;padding:1rem;border-radius:.5rem;}</style>" +
    "</head><body><h1>OpenAPI explorer unavailable</h1>" +
    `<pre>${Bun.escapeHTML(message)}</pre>` +
    `<p>The JSON document is still available at <a href="${Bun.escapeHTML(jsonHref)}">` +
    `${Bun.escapeHTML(jsonHref)}</a>.</p></body></html>`;
  return new Response(html, {
    status: 500,
    headers: {
      "content-type": "text/html; charset=utf-8",
      "cache-control": "no-store",
    },
  });
};

const sha256Etag = (content: string): string =>
  `"sha256-${new Bun.CryptoHasher("sha256").update(content).digest("hex")}"`;

interface RenderedPage {
  readonly html: string;
  readonly etag: string;
}

/**
 * OpenAPI 运行时门面：持有生成结果、序列化 JSON、ETag 缓存与统一访问控制，
 * 供文档 Controller 响应 `/openapi.json`、`/docs` 及静态资产请求。
 */
export class OpenApiExplorer {
  readonly document: OpenApiDocument;
  readonly warnings: readonly string[];
  readonly json: string;
  readonly etag: string;

  readonly #renderer: DocsRenderer | undefined;
  readonly #authorize: DocsAuthorize | undefined;
  readonly #path: string;
  readonly #rawPath: string;
  readonly #jsonPath: string;
  #renderedPage: Promise<RenderedPage> | undefined;

  constructor(generated: GeneratedDocument, config: ResolvedOpenApiOptions) {
    this.document = generated.document;
    this.warnings = Object.freeze([...generated.warnings]);
    this.json = JSON.stringify(generated.document);
    this.etag = sha256Etag(this.json);
    this.#renderer = config.renderer;
    this.#authorize = config.authorize;
    this.#rawPath = config.path;
    this.#path = joinRoutePrefix(config.prefix, config.path);
    this.#jsonPath = joinRoutePrefix(config.prefix, config.jsonPath);
  }

  /** 页面渲染结果与对应 ETag 缓存 Promise；失败时移除缓存，允许后续重试。 */
  #renderPage(): Promise<RenderedPage> {
    const renderer = this.#renderer;
    if (renderer === undefined) {
      throw new OpenApiError(
        "No renderer is configured, so @sunxjs/openapi serves the document alone. " +
          "Pass one: `renderer: new ScalarRenderer()` from '@sunxjs/openapi/scalar', " +
          "or `new SwaggerRenderer()` from '@sunxjs/openapi/swagger'.",
      );
    }
    if (this.#renderedPage === undefined) {
      const rendering = (async (): Promise<RenderedPage> => {
        const html = await renderer.page(this.document, {
          jsonHref: this.#jsonPath,
          mountedAt: this.#path,
          warnings: this.warnings,
        });
        return { html, etag: sha256Etag(html) };
      })();
      this.#renderedPage = rendering;
      void rendering.catch(() => {
        if (this.#renderedPage === rendering) this.#renderedPage = undefined;
      });
    }
    return this.#renderedPage;
  }

  /** 获取渲染后的 HTML 文档页面（缓存 Promise，无 renderer 时同步抛错）。 */
  page(): Promise<string> {
    return this.#renderPage().then((entry) => entry.html);
  }

  /** 按名称读取文档 UI 资产；未配置 renderer 时返回 404。 */
  async asset(name: string): Promise<Response> {
    if (this.#renderer === undefined) return notFound();
    return this.#renderer.asset(name);
  }

  /** 处理 JSON 文档请求，支持 `authorize` 鉴权与 `ETag` / `304 Not Modified`。 */
  async respondJson(request: Request): Promise<Response> {
    const refused = await this.#gate(request);
    if (refused !== undefined) return refused;

    if (this.#matchesIfNoneMatch(request.headers.get("if-none-match"), this.etag)) {
      return new Response(null, {
        status: 304,
        headers: { etag: this.etag, "cache-control": "no-cache" },
      });
    }

    return new Response(this.json, {
      headers: {
        "content-type": "application/json; charset=utf-8",
        etag: this.etag,
        "cache-control": "no-cache",
      },
    });
  }

  /** 处理文档页面请求，支持 `authorize` 鉴权与 `ETag` / `304 Not Modified`，失败时返回 500 降级页。 */
  async respondPage(request: Request): Promise<Response> {
    const refused = await this.#gate(request);
    if (refused !== undefined) return refused;

    try {
      const { html, etag } = await this.#renderPage();
      if (this.#matchesIfNoneMatch(request.headers.get("if-none-match"), etag)) {
        return new Response(null, {
          status: 304,
          headers: { etag, "cache-control": "no-cache" },
        });
      }
      return new Response(html, {
        headers: {
          "content-type": "text/html; charset=utf-8",
          etag,
          "cache-control": "no-cache",
        },
      });
    } catch (error) {
      return errorPage(error, this.#jsonPath);
    }
  }

  /** 处理页面静态资产请求，统一经过 `authorize` 鉴权，异常统一降级为 404。 */
  async respondAsset(request: Request): Promise<Response> {
    const refused = await this.#gate(request);
    if (refused !== undefined) return refused;

    const name = this.#assetName(new URL(request.url).pathname);
    if (name === undefined) return notFound();

    try {
      return await this.asset(name);
    } catch {
      return notFound();
    }
  }

  async #gate(request: Request): Promise<Response | undefined> {
    if (this.#authorize === undefined) return undefined;
    const decision = await this.#authorize(request);
    if (decision instanceof Response) return decision;
    return decision === true ? undefined : notFound();
  }

  #assetName(pathname: string): string | undefined {
    const prefixes =
      this.#path === this.#rawPath ? [`${this.#path}/`] : [`${this.#path}/`, `${this.#rawPath}/`];
    for (const prefix of prefixes) {
      if (!pathname.startsWith(prefix)) continue;
      const name = pathname.slice(prefix.length);
      if (name === "") return undefined;
      try {
        return decodeURIComponent(name);
      } catch {
        return undefined;
      }
    }
    return undefined;
  }

  #matchesIfNoneMatch(header: string | null, expectedEtag: string): boolean {
    if (header === null) return false;
    if (header.trim() === "*") return true;
    for (const candidate of header.split(",")) {
      const normalized = candidate.trim().replace(/^W\//, "");
      if (normalized === expectedEtag) return true;
    }
    return false;
  }
}
