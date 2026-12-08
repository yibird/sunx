import type { OpenApiDocument } from "./types.ts";

export interface PageOptions {
  /** JSON 文档地址；页面 `<noscript>` 会链接它。 */
  readonly jsonHref: string;
  /** 页面挂载路径；资产地址基于它。 */
  readonly mountedAt: string;
  /** 生成阶段的警告；内置 shell 会展示。 */
  readonly warnings: readonly string[];
}

export interface DocsRenderer {
  /** 整个 HTML 页面。文档对象已经生成，不需要再请求 JSON。 */
  page(document: OpenApiDocument, options: PageOptions): string | Promise<string>;

  /** 一个页面链接的资源。不在允许列表中的名字返回 404。 */
  asset(name: string): Response | Promise<Response>;
}

/**
 * 页面资源来源：
 * - `package`：使用消费者安装的可选 peer，同源、可离线；
 * - `cdn`：使用内置固定版本的 CDN 地址，零安装；
 * - 对象：完全由调用者提供脚本/样式地址。
 */
export type RendererAssets =
  | "package"
  | "cdn"
  | {
      readonly scripts: readonly string[];
      readonly styles?: readonly string[];
      readonly favicon?: string;
    };
