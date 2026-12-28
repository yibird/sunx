import type { TelemetryAttributes } from "../telemetry.ts";

/** 码点字典序比较（不依赖系统 locale，确保跨环境输出完全确定）。 */
export function compareCodePoint(a: string, b: string): number {
  return a < b ? -1 : a > b ? 1 : 0;
}

/** 将指标名清洗为合法 Prometheus 指标标识（`[a-zA-Z_:][a-zA-Z0-9_:]*`）。 */
export function sanitizeMetricName(name: string, prefix?: string): string {
  const cleanPrefix =
    prefix !== undefined ? prefix.replace(/[^a-zA-Z0-9_:]/g, "_").replace(/_+$/g, "") : "";
  const combined = cleanPrefix.length > 0 ? `${cleanPrefix}_${name.replace(/^_+/g, "")}` : name;
  const replaced = combined.replace(/[^a-zA-Z0-9_:]/g, "_");
  return /^[0-9]/.test(replaced) ? `_${replaced}` : replaced;
}

/** 将标签键清洗为合法 Prometheus 标签名（`[a-zA-Z_][a-zA-Z0-9_]*`）。 */
export function sanitizeLabelName(key: string): string {
  const replaced = key.replace(/[^a-zA-Z0-9_]/g, "_");
  if (replaced.length === 0) return "";
  return /^[0-9]/.test(replaced) ? `_${replaced}` : replaced;
}

/** 按 Prometheus 0.0.4 文本格式规范转义标签值中的 `\`、`"` 与换行符 `\n`。 */
function escapeLabelValue(value: string): string {
  return value.replace(/[\\"\n]/g, (ch) => {
    if (ch === "\\") return "\\\\";
    if (ch === '"') return '\\"';
    return "\\n";
  });
}

/** 构造规范化且排序后的 Prometheus 标签串（不含外层花括号），同时作为唯一时间序列键。 */
export function serializeLabels(
  defaultLabels: ReadonlyMap<string, string> | undefined,
  attributes: TelemetryAttributes | undefined,
  excludeLe: boolean,
): string {
  let merged: Map<string, string> | undefined;
  if (defaultLabels !== undefined && defaultLabels.size > 0) {
    merged = new Map(defaultLabels);
    if (excludeLe) {
      merged.delete("le");
    }
  }
  if (attributes !== undefined) {
    for (const [rawKey, rawValue] of Object.entries(attributes)) {
      if (rawValue === undefined) continue;
      const key = sanitizeLabelName(rawKey);
      if (key.length === 0 || (excludeLe && key === "le")) continue;
      if (merged === undefined) merged = new Map();
      merged.set(key, String(rawValue));
    }
  }
  if (merged === undefined || merged.size === 0) {
    return "";
  }
  const keys = [...merged.keys()].sort(compareCodePoint);
  const parts: string[] = [];
  for (const key of keys) {
    parts.push(`${key}="${escapeLabelValue(merged.get(key)!)}"`);
  }
  return parts.join(",");
}
