// @sunxjs/transform-ignore
import { HttpDefinitionError, type HttpContext } from "@sunxjs/http";

export type CompressionEncoding = "zstd" | "br" | "gzip" | "deflate";

export interface CompressOptions {
  /** 服务端允许并按优先级排序的压缩编码列表（默认 `["zstd", "br", "gzip", "deflate"]`）。 */
  readonly encodings?: readonly CompressionEncoding[];
  /** 触发压缩的最小响应字节阈值（默认 `1024` 字节）。 */
  readonly threshold?: number;
  /** 可选压缩级别（zstd `1..22`，br `0..11`，gzip/deflate `0..9`）。 */
  readonly level?: number;
  /** 自定义判断响应 `Content-Type` 是否应压缩的谓词。 */
  readonly filter?: (contentType: string, res: Response, ctx: HttpContext) => boolean;
  /** 按请求跳过压缩的谓词。 */
  readonly skip?: (ctx: HttpContext) => boolean;
}

const ALLOWED_KEYS = ["encodings", "threshold", "level", "filter", "skip"] as const;
export const VALID_ENCODINGS: readonly CompressionEncoding[] = ["zstd", "br", "gzip", "deflate"];

export function assertOptionKeys(options: unknown): void {
  if (!options || typeof options !== "object" || Array.isArray(options)) {
    throw new HttpDefinitionError("compress options must be an object.");
  }
  for (const key of Object.keys(options)) {
    if (!(ALLOWED_KEYS as readonly string[]).includes(key)) {
      throw new HttpDefinitionError(`compress: unknown option "${key}".`);
    }
  }
}
