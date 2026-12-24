/**
 * 面向 JSON 兼容值的块状 YAML 输出。只实现 OpenAPI 文档需要的子集：
 * 对象、数组、字符串、有限数字、布尔与 null；不处理锚点、标签或自定义类型。
 *
 * 不引入第三方依赖；字符串按需使用 JSON 双引号转义，输出是合法 YAML 1.2，
 * 且能经由 `Bun.YAML.parse` 无损往返解析。
 */

/**
 * 合法 YAML 1.2 裸标量（plain scalar）白名单：
 * - 首字符排除 `@`、`` ` `` 等 YAML 1.2 保留指示符，以及 `-`、`?`、`:`、`#`、空白等结构符号；
 * - 内部不含空白和 `#`，避免触发注释或键值分隔符。
 */
import { isArray, isBoolean, isNumber, isString } from "@sunxjs/core/internal";

const PLAIN = /^[A-Za-z0-9_./][A-Za-z0-9_./@:{}()-]*$/;
/** YAML 1.2 Core Schema 数值字面量：十进制、浮点（含尾随小数点 `12.` / `12.e1`）、十六/八/二进制。 */
const NUMERIC =
  /^[-+]?(?:0[xX][0-9a-fA-F]+|0[oO][0-7]+|0[bB][01]+|(?:\d+(?:\.\d*)?|\.\d+)(?:[eE][-+]?\d+)?)$/;
/** YAML 1.2 Core Schema 特殊浮点字面量：`.inf` / `+.inf` / `-.inf` / `.nan`（不区分大小写）。 */
const SPECIAL_FLOAT = /^[-+]?\.(?:inf|nan)$/i;
/** YAML 1.1/1.2 常见日期字面量，防止被解析为时间戳对象。 */
const DATE_LIKE = /^\d{4}-\d{2}-\d{2}(?:[Tt ].*)?$/;
/** YAML 文档分隔符 `---` 与结束符 `...`。 */
const DOC_MARKER = /^(?:---|\.\.\.)$/;
/** 包含冒号加空白或以冒号结尾的字符串会被当作映射值分隔符，必须加引号。 */
const COLON_INDICATOR = /:\s|:$/;
/** YAML 1.1/1.2 布尔与空值关键字（统一转小写匹配）。 */
const RESERVED = new Set(["true", "false", "null", "~", "yes", "no", "on", "off", "y", "n"]);

/** 使用 JSON 双引号转义字符串，并额外转义行分隔符 U+2028 / U+2029。 */
const quote = (value: string): string =>
  JSON.stringify(value)
    .replace(/\u2028/g, "\\u2028")
    .replace(/\u2029/g, "\\u2029");

/** 将字符串格式化为 YAML 标量；可能被误解析或违反语法时强制使用双引号。 */
const stringScalar = (value: string): string => {
  if (
    value === "" ||
    value !== value.trim() ||
    !PLAIN.test(value) ||
    COLON_INDICATOR.test(value) ||
    NUMERIC.test(value) ||
    SPECIAL_FLOAT.test(value) ||
    DATE_LIKE.test(value) ||
    DOC_MARKER.test(value) ||
    RESERVED.has(value.toLowerCase())
  ) {
    return quote(value);
  }
  return value;
};

const pad = (indent: number): string => " ".repeat(indent);

/** 判断对象是否没有任何非 undefined 的自有可枚举属性（零中间数组分配）。 */
const isEmptyObject = (value: Record<string, unknown>): boolean => {
  for (const key in value) {
    if (Object.hasOwn(value, key) && value[key] !== undefined) return false;
  }
  return true;
};

/** 标量、空数组/空对象返回单行；需要块状展开时返回 undefined。 */
const inline = (value: unknown): string | undefined => {
  if (value === null || value === undefined) return "null";
  if (isBoolean(value)) return value ? "true" : "false";
  if (isNumber(value)) return Number.isFinite(value) ? String(value) : "null";
  if (isString(value)) return stringScalar(value);
  if (isArray(value)) return value.length === 0 ? "[]" : undefined;
  if (typeof value === "object") {
    return isEmptyObject(value as Record<string, unknown>) ? "{}" : undefined;
  }
  return quote(String(value));
};

const keyText = (key: string): string => stringScalar(key);

/**
 * 递归向共享行缓冲区 `out` 写入块状 YAML，避免 `push(...nested)` 参数展开在大型文档上
 * 触发调用栈溢出或产生 O(N × depth) 中间数组拷贝。
 */
const writeBlock = (value: unknown, indent: number, out: string[]): void => {
  const single = inline(value);
  if (single !== undefined) {
    out.push(`${pad(indent)}${single}`);
    return;
  }

  const prefix = pad(indent);

  if (isArray(value)) {
    for (const item of value) {
      const itemInline = inline(item);
      if (itemInline !== undefined) {
        out.push(`${prefix}- ${itemInline}`);
        continue;
      }
      const start = out.length;
      writeBlock(item, indent + 2, out);
      out[start] = `${prefix}- ${(out[start] as string).slice(indent + 2)}`;
    }
    return;
  }

  for (const [key, entry] of Object.entries(value as Record<string, unknown>)) {
    if (entry === undefined) continue;
    const entryInline = inline(entry);
    if (entryInline !== undefined) {
      out.push(`${prefix}${keyText(key)}: ${entryInline}`);
    } else {
      out.push(`${prefix}${keyText(key)}:`);
      writeBlock(entry, indent + 2, out);
    }
  }
};

/** 将 JSON 兼容值序列化为块状 YAML，末尾带换行。 */
export const toYaml = (value: unknown): string => {
  const out: string[] = [];
  writeBlock(value, 0, out);
  return `${out.join("\n")}\n`;
};
