/**
 * 校验可信请求 ID：仅允许 1–128 位无控制字符、无空白的可打印 ASCII，
 * 防止 HTTP/邮件响应头拆分（CRLF 注入）与日志伪造。
 */
export const SAFE_REQUEST_ID_RE = /^[\x21-\x7E]{1,128}$/;

/**
 * 安全写入普通对象属性：
 * - 普通键直接赋值以保持 JSC fast-property 内联缓存（IC）；
 * - 仅对 `"__proto__"` 回退到 `Object.defineProperty`，防止原型污染。
 */
export function setProp<V = unknown>(target: Record<string, V>, key: string, value: V): void {
  if (key === "__proto__") {
    Object.defineProperty(target, key, {
      value,
      enumerable: true,
      writable: true,
      configurable: true,
    });
  } else {
    target[key] = value;
  }
}

/** 大小写不敏感查找字符串头。 */
export function getHeaderIgnoreCase(
  headers: Readonly<Record<string, string>> | undefined,
  name: string,
): string | undefined {
  if (!headers) return undefined;
  if (Object.hasOwn(headers, name)) return headers[name];
  const lower = name.toLowerCase();
  for (const key of Object.keys(headers)) {
    if (key.toLowerCase() === lower) {
      return headers[key];
    }
  }
  return undefined;
}

/** 大小写不敏感判断字典中是否已存在指定头名。 */
export function hasHeaderIgnoreCase(
  headers: Readonly<Record<string, string>>,
  name: string,
): boolean {
  return getHeaderIgnoreCase(headers, name) !== undefined;
}

/** 共享冻结空上下文字典，供无业务字段日志零分配复用，并在格式化器中 `===` 常数时间短路。 */
export const EMPTY_CONTEXT: Readonly<Record<string, unknown>> = Object.freeze({});

/** 判断对象是否包含任意自有可枚举属性（避免分配 `Object.keys()` 数组）。 */
export function hasOwnKeys(record: Readonly<Record<string, unknown>>): boolean {
  if (record === EMPTY_CONTEXT) return false;
  for (const key in record) {
    if (Object.hasOwn(record, key)) return true;
  }
  return false;
}
