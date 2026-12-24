import type { DocsRenderer, PageOptions } from "../renderer.ts";
import type { OpenApiDocument } from "../types.ts";
import { isString } from "@sunxjs/core/internal";

/** 契约测试使用的最小有效文档；调用方可以用自己的文档覆盖。 */
export const DOCS_CONTRACT_DOCUMENT: OpenApiDocument = Object.freeze({
  openapi: "3.1.0",
  info: Object.freeze({ title: "Contract API", version: "1.0.0" }),
  tags: Object.freeze([]),
  paths: Object.freeze({}),
  components: Object.freeze({ schemas: Object.freeze({}) }),
});

export interface DocsRendererContractOptions {
  /** 传给 `page()` 的文档；默认 `DOCS_CONTRACT_DOCUMENT`。 */
  readonly document?: OpenApiDocument;
  /** 覆盖 `page()` 的挂载信息。 */
  readonly pageOptions?: Partial<PageOptions>;
  /** 已知资源名；每一项都必须返回 200 Response。 */
  readonly assets?: readonly string[];
  /** 用于验证 404 的未知资源名；默认随机生成。 */
  readonly unknownAsset?: string;
}

function contractError(caseName: string, message: string): never {
  throw new Error(`DocsRenderer contract failed [${caseName}]: ${message}`);
}

/**
 * 验证 DocsRenderer 的页面与资源契约：
 * - `page()` 返回包含 `<html` 的非空字符串；
 * - `assets` 中的名字返回 200 Response；
 * - 未知资源名返回 404 Response。
 *
 * 不依赖测试框架；失败时抛出带用例名的 Error。
 */
export async function verifyDocsRendererContract(
  renderer: DocsRenderer,
  options: DocsRendererContractOptions = {},
): Promise<void> {
  const document = options.document ?? DOCS_CONTRACT_DOCUMENT;
  const pageOptions: PageOptions = {
    jsonHref: options.pageOptions?.jsonHref ?? "/openapi.json",
    mountedAt: options.pageOptions?.mountedAt ?? "/docs",
    warnings: options.pageOptions?.warnings ?? [],
  };

  const html = await renderer.page(document, pageOptions);
  if (!isString(html) || html.trim().length === 0)
    contractError("page", "page() must return a non-empty string");
  if (!/<html[\s>]/i.test(html))
    contractError("page", "page() must return a complete HTML document containing <html>");

  for (const name of options.assets ?? []) {
    const asset = await renderer.asset(name);
    if (!(asset instanceof Response))
      contractError("asset", `asset("${name}") must return a Response`);
    if (asset.status !== 200)
      contractError("asset", `asset("${name}") returned ${asset.status}, expected 200`);
  }

  const unknown = options.unknownAsset ?? `missing-${crypto.randomUUID()}`;
  const missing = await renderer.asset(unknown);
  if (!(missing instanceof Response))
    contractError("unknown asset", `asset("${unknown}") must return a Response`);
  if (missing.status !== 404)
    contractError("unknown asset", `asset("${unknown}") returned ${missing.status}, expected 404`);
}
