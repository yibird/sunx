import type { RendererAssets } from "../../renderer.ts";
import { embedJson } from "../../shell.ts";
import { assertJsonSerializableOption } from "../assets.ts";

export type SwaggerDocExpansion = "list" | "full" | "none";
export type SwaggerModelRendering = "example" | "model";
export type SwaggerSubmitMethod =
  | "get"
  | "put"
  | "post"
  | "delete"
  | "options"
  | "head"
  | "patch"
  | "trace";

export interface SwaggerRendererOptions {
  /** 资源来源；默认 package。 */
  readonly assets?: RendererAssets;
  /** 页面图标；false 表示不输出。 */
  readonly favicon?: string | false;
  /** 页面 <title>；默认 "<info.title> <info.version>"。 */
  readonly title?: string;

  readonly layout?: string;
  readonly queryConfigEnabled?: boolean;
  readonly deepLinking?: boolean;
  readonly displayOperationId?: boolean;
  readonly defaultModelsExpandDepth?: number;
  readonly defaultModelExpandDepth?: number;
  readonly defaultModelRendering?: SwaggerModelRendering;
  readonly displayRequestDuration?: boolean;
  readonly docExpansion?: SwaggerDocExpansion;
  readonly filter?: boolean | string;
  readonly maxDisplayedTags?: number;
  readonly showExtensions?: boolean;
  readonly showCommonExtensions?: boolean;
  readonly tryItOutEnabled?: boolean;
  readonly requestSnippetsEnabled?: boolean;
  readonly syntaxHighlight?: boolean;
  readonly oauth2RedirectUrl?: string;
  readonly showMutatedRequest?: boolean;
  readonly supportedSubmitMethods?: readonly SwaggerSubmitMethod[];
  readonly withCredentials?: boolean;
  readonly persistAuthorization?: boolean;
  /**
   * Swagger UI 上游默认把文档发送到 validator.swagger.io。
   * 这里默认 null，显式关闭第三方校验。
   */
  readonly validatorUrl?: string | null;
  /** 其余 Swagger UI 配置；必须是可 JSON 序列化的值，函数会被拒绝。 */
  readonly extra?: Readonly<Record<string, unknown>>;
}

export const DEFAULT_SWAGGER_OPTIONS: SwaggerRendererOptions = Object.freeze({
  deepLinking: true,
  validatorUrl: null,
  layout: "BaseLayout",
});

/** shell 与 boot 自己拥有的键，调用者不能通过这些字段替换文档或挂载点。 */
const RESERVED_KEYS = new Set([
  "assets",
  "favicon",
  "title",
  "extra",
  "dom_id",
  "domNode",
  "spec",
  "url",
  "presets",
]);

/** 生成 `SwaggerUIBundle(options)` 的 JSON 参数。 */
export const renderSwaggerOptions = (options: SwaggerRendererOptions): string => {
  const merged: Record<string, unknown> = {
    ...DEFAULT_SWAGGER_OPTIONS,
    ...options,
    ...options.extra,
  };
  for (const key of RESERVED_KEYS) delete merged[key];

  for (const [key, value] of Object.entries(merged)) {
    if (value === undefined) {
      delete merged[key];
      continue;
    }
    assertJsonSerializableOption(value, key, "SwaggerRenderer");
  }
  return embedJson(merged);
};
