import type { RendererAssets } from "../../renderer.ts";
import { embedJson } from "../../shell.ts";
import { assertJsonSerializableOption } from "../assets.ts";

export const SCALAR_THEMES = Object.freeze([
  "default",
  "alternate",
  "moon",
  "purple",
  "solarized",
  "bluePlanet",
  "deepSpace",
  "saturn",
  "kepler",
  "mars",
  "laserwave",
  "none",
] as const);

export type ScalarTheme = (typeof SCALAR_THEMES)[number];
export type ScalarLayout = "modern" | "classic";

export interface ScalarOptions {
  /** 资源来源；默认 package。 */
  readonly assets?: RendererAssets;
  /** 页面图标；false 表示不输出。 */
  readonly favicon?: string | false;
  /** 页面 <title>；默认 "<info.title> <info.version>"。 */
  readonly title?: string;

  readonly theme?: ScalarTheme;
  readonly layout?: ScalarLayout;
  readonly darkMode?: boolean;
  readonly forceDarkModeState?: "dark" | "light";
  readonly hideDarkModeToggle?: boolean;
  readonly showSidebar?: boolean;
  readonly hideModels?: boolean;
  readonly hideSearch?: boolean;
  readonly hideDownloadButton?: boolean;
  readonly hideTestRequestButton?: boolean;
  readonly hideClientButton?: boolean;
  readonly defaultOpenAllTags?: boolean;
  readonly documentDownloadType?: "json" | "yaml" | "both" | "none";
  readonly searchHotKey?: string;
  readonly baseServerURL?: string;
  readonly customCss?: string;
  readonly persistAuth?: boolean;
  readonly operationTitleSource?: "summary" | "path";
  readonly proxyUrl?: string;
  /**
   * Scalar 的在线字体。默认 false：文档页不应为了字体访问 fonts.scalar.com。
   */
  readonly withDefaultFonts?: boolean;
  /** 其余 Scalar 配置；必须是可 JSON 序列化的值，函数会被拒绝。 */
  readonly extra?: Readonly<Record<string, unknown>>;
}

export const DEFAULT_SCALAR_OPTIONS: ScalarOptions = Object.freeze({
  withDefaultFonts: false,
});

/** shell 与 boot 自己拥有的键，调用者不能通过这些字段替换文档或挂载点。 */
const RESERVED_KEYS = new Set(["assets", "favicon", "title", "extra", "content", "url", "spec"]);

/** 生成 `Scalar.createApiReference(el, options)` 的 JSON 参数。 */
export const renderScalarOptions = (options: ScalarOptions): string => {
  const merged: Record<string, unknown> = {
    ...DEFAULT_SCALAR_OPTIONS,
    ...options,
    ...options.extra,
  };
  for (const key of RESERVED_KEYS) delete merged[key];

  for (const [key, value] of Object.entries(merged)) {
    if (value === undefined) {
      delete merged[key];
      continue;
    }
    assertJsonSerializableOption(value, key, "ScalarRenderer");
  }
  return embedJson(merged);
};
