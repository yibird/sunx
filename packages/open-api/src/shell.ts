import type { OpenApiDocument } from "./types.ts";

/** 每个 Renderer 读取文档的元素 id。 */
export const DOCUMENT_ELEMENT_ID = "sunx-openapi-document";

export interface ShellParts {
  /** Renderer 挂载元素 id。 */
  readonly mountId: string;
  /** 样式表地址，按顺序加载。 */
  readonly styles?: readonly string[];
  /** 脚本地址，按顺序加载后执行 boot。 */
  readonly scripts: readonly string[];
  /** boot 脚本源码。 */
  readonly boot: string;
  /** 追加到 shell 自身样式后的 CSS。 */
  readonly css?: string;
  /** 页面标题；缺省为 `<info.title> <info.version>`。 */
  readonly title?: string;
  /** 页面图标；`false` 表示不输出。 */
  readonly icon?: string | false;
  /** JSON 文档地址，供 `<noscript>` 链接。 */
  readonly jsonHref: string;
  /** 生成警告；以折叠面板展示。 */
  readonly warnings?: readonly string[];
}

/** JSON.stringify 会保留 `</script` 之外的 HTML 结束标签风险；统一转义 `<`。 */
export const embedJson = (value: unknown): string =>
  (JSON.stringify(value) ?? "null")
    .replace(/</g, "\\u003c")
    .replace(/\u2028/g, "\\u2028")
    .replace(/\u2029/g, "\\u2029");

/** 声明一个从嵌入 JSON 读取文档的变量。 */
export const readDocument = (name: string): string =>
  `var ${name}=JSON.parse(document.getElementById(${embedJson(DOCUMENT_ELEMENT_ID)}).textContent);`;

const warningsBlock = (warnings: readonly string[]): string => {
  if (warnings.length === 0) return "";
  return (
    '<details class="sunx-openapi-warnings">' +
    `<summary>${warnings.length} schema warning${warnings.length === 1 ? "" : "s"}</summary>` +
    `<ul>${warnings.map((warning) => `<li>${Bun.escapeHTML(warning)}</li>`).join("")}</ul>` +
    "</details>"
  );
};

/**
 * 将元素 id 转义为合法 CSS 标识符（遵循 CSSOM `CSS.escape` 规则），
 * 防止恶意或包含特殊字符的 `mountId` 注入 CSS 选择器或闭合 `<style>` 标签。
 */
const escapeCssIdent = (id: string): string => {
  if (id === "-") return "\\-";
  let result = "";
  for (let i = 0; i < id.length; i += 1) {
    const code = id.charCodeAt(i);
    const char = id[i] as string;
    if (
      (i === 0 && code >= 0x30 && code <= 0x39) ||
      (i === 1 && code >= 0x30 && code <= 0x39 && id.charCodeAt(0) === 0x2d) ||
      !/[A-Za-z0-9_-]/.test(char)
    ) {
      result += `\\${code.toString(16)} `;
    } else {
      result += char;
    }
  }
  return result;
};

/** 中和任意大小写的 `</style` 序列，防止自定义 CSS 逃逸出 `<style>` 块导致 XSS。 */
const escapeStyleContent = (css: string): string => css.replace(/<\/(style)/gi, "<\\/$1");

const baseCss = (mountId: string): string => `
html { box-sizing: border-box; }
*, *:before, *:after { box-sizing: inherit; }
html, body { margin: 0; padding: 0; }
#${escapeCssIdent(mountId)}:empty::after {
  content: 'Loading the API explorer\\2026';
  display: block; padding: 3rem 1.5rem; text-align: center; opacity: .6;
  font: 15px/1.6 ui-sans-serif, system-ui, -apple-system, Segoe UI, Roboto, sans-serif;
}
.sunx-openapi-warnings {
  margin: .75rem 1.5rem; padding: .5rem .75rem; border: 1px solid #d4a72c;
  border-radius: .375rem; background: #fffbe6; color: #3d2f00;
  font: 13px/1.5 ui-sans-serif, system-ui, sans-serif;
}
.sunx-openapi-warnings ul { margin: .5rem 0 0; padding-left: 1.25rem; }
.no-js { padding: 3rem 1.5rem; text-align: center;
  font: 15px/1.6 ui-sans-serif, system-ui, sans-serif; }
`;

/**
 * 所有 Renderer 共用的 HTML 骨架。文档嵌入 JSON，不通过 URL 二次请求；
 * 脚本/样式默认同源，CDN 模式由 Renderer 传入外部地址。
 */
export const renderShell = (document: OpenApiDocument, parts: ShellParts): string => {
  const title = parts.title ?? `${document.info.title} ${document.info.version}`;
  const icon = parts.icon ?? false;
  const styleText = escapeStyleContent(`${baseCss(parts.mountId)}${parts.css ?? ""}`);

  return (
    '<!doctype html><html lang="en"><head><meta charset="utf-8">' +
    '<meta name="viewport" content="width=device-width, initial-scale=1">' +
    `<title>${Bun.escapeHTML(title)}</title>` +
    (parts.styles ?? [])
      .map((href) => `<link rel="stylesheet" href="${Bun.escapeHTML(href)}">`)
      .join("") +
    (icon === false ? "" : `<link rel="icon" href="${Bun.escapeHTML(icon)}">`) +
    `<style>${styleText}</style></head><body>` +
    warningsBlock(parts.warnings ?? []) +
    `<div id="${Bun.escapeHTML(parts.mountId)}"></div>` +
    '<noscript><p class="no-js">This API explorer needs JavaScript. ' +
    `The document itself is at <a href="${Bun.escapeHTML(parts.jsonHref)}">` +
    `${Bun.escapeHTML(parts.jsonHref)}</a>.</p></noscript>` +
    `<script type="application/json" id="${DOCUMENT_ELEMENT_ID}">` +
    `${embedJson(document)}</script>` +
    parts.scripts.map((src) => `<script src="${Bun.escapeHTML(src)}"></script>`).join("") +
    `<script>${parts.boot}</script></body></html>`
  );
};
