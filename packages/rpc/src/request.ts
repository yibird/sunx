/** 从任意 URL 字符串中提取 pathname（不依赖 `new URL()`，避免每次请求解析完整 URL）。 */
export function extractPathname(url: string): string {
  const schemeEnd = url.indexOf("://");
  const pathStart = schemeEnd === -1 ? 0 : url.indexOf("/", schemeEnd + 3);
  if (pathStart === -1) return "/";
  const queryIdx = url.indexOf("?", pathStart);
  const hashIdx = url.indexOf("#", pathStart);
  let end = url.length;
  if (queryIdx !== -1 && queryIdx < end) end = queryIdx;
  if (hashIdx !== -1 && hashIdx < end) end = hashIdx;
  return url.slice(pathStart, end) || "/";
}

/**
 * 归一化挂载前缀：去空白、`""` / `"/"` 归一为 `""`、补齐前导 `/`、去掉尾部 `/`。
 * 各协议自行决定缺省值与合法性校验，本函数只负责共用的形态归一化。
 */
export function normalizePrefixCore(prefix: string): string {
  const trimmed = prefix.trim();
  if (trimmed.length === 0 || trimmed === "/") return "";
  const leading = trimmed.startsWith("/") ? trimmed : `/${trimmed}`;
  return leading.replace(/\/+$/, "");
}

/** 从 URL 查询串读取单个参数（不解析完整 URL）。 */
export function extractQueryParam(url: string, name: string): string | null {
  const queryIdx = url.indexOf("?");
  if (queryIdx === -1) return null;
  const hashIdx = url.indexOf("#", queryIdx);
  const query = hashIdx === -1 ? url.slice(queryIdx + 1) : url.slice(queryIdx + 1, hashIdx);
  return new URLSearchParams(query).get(name);
}
