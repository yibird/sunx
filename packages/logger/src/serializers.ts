import { setProp } from "./internal.ts";
import type { LogSerializer } from "./types.ts";

/** 序列化错误对象时的最大 `cause` / `AggregateError.errors` 递归深度。 */
const DEFAULT_MAX_ERROR_DEPTH = 5;

/** 安全读取对象属性，防止损坏的 getter 抛出异常破坏日志路径。 */
function safeGet(target: object, key: string): unknown {
  try {
    return (target as Record<string, unknown>)[key];
  } catch (error) {
    return `[Unreadable: ${error instanceof Error ? error.message : String(error)}]`;
  }
}

/**
 * 将 `Error`（含 `AggregateError`、嵌套 `cause` 链及 `code`/`status` 等自定义可枚举属性）
 * 序列化为纯数据对象，自动防护循环引用与超深 `cause` 链。
 * 非 `Error` 值原样交由后续清洗阶段处理。
 */
export function serializeError(value: unknown, maxDepth = DEFAULT_MAX_ERROR_DEPTH): unknown {
  if (!(value instanceof Error)) return value;
  const ancestors = new WeakSet<object>();
  return serializeErrorInner(value, 0, Math.max(1, maxDepth), ancestors);
}

function serializeErrorInner(
  error: Error,
  depth: number,
  maxDepth: number,
  ancestors: WeakSet<object>,
): Record<string, unknown> {
  if (ancestors.has(error)) {
    return { name: error.name || "Error", message: "[Circular]" };
  }
  ancestors.add(error);
  try {
    const out: Record<string, unknown> = {
      name: typeof error.name === "string" && error.name.length > 0 ? error.name : "Error",
      message: typeof error.message === "string" ? error.message : String(error.message ?? ""),
    };

    const code = safeGet(error, "code");
    if (code !== undefined) {
      out.code = code;
    }

    if (typeof error.stack === "string" && error.stack.length > 0) {
      out.stack = error.stack;
    }

    // 保留 Error 实例上附加的可枚举诊断属性（如 status、retryable、transport、details 等）。
    for (const key of Object.keys(error)) {
      if (
        key === "name" ||
        key === "message" ||
        key === "stack" ||
        key === "code" ||
        key === "cause" ||
        key === "errors"
      ) {
        continue;
      }
      const prop = safeGet(error, key);
      if (prop !== undefined) {
        setProp(
          out,
          key,
          prop instanceof Error
            ? depth + 1 < maxDepth
              ? serializeErrorInner(prop, depth + 1, maxDepth, ancestors)
              : { name: prop.name, message: prop.message }
            : prop,
        );
      }
    }

    // AggregateError.errors 数组递归投影。
    if (error instanceof AggregateError && Array.isArray(error.errors)) {
      out.errors = error.errors.map((item) => {
        if (!(item instanceof Error)) return item;
        if (depth + 1 >= maxDepth) {
          return { name: item.name || "Error", message: item.message };
        }
        return serializeErrorInner(item, depth + 1, maxDepth, ancestors);
      });
    }

    // Error.cause 链递归投影。
    const cause = safeGet(error, "cause");
    if (cause !== undefined) {
      if (cause instanceof Error) {
        out.cause =
          depth + 1 < maxDepth
            ? serializeErrorInner(cause, depth + 1, maxDepth, ancestors)
            : { name: cause.name || "Error", message: cause.message };
      } else {
        out.cause = cause;
      }
    }

    return out;
  } finally {
    ancestors.delete(error);
  }
}

/** 将 Web `Headers` 安全投影为小写键普通对象（敏感头将在后续脱敏阶段自动掩码）。 */
function serializeHeaders(headers: Headers): Record<string, string> {
  const out: Record<string, string> = {};
  headers.forEach((value, key) => {
    setProp(out, key.toLowerCase(), value);
  });
  return out;
}

/**
 * Web 标准 `Request` 序列化器：提取 `method`、`url`、`headers` 而不读取请求体流。
 * 敏感请求头（`authorization`、`cookie`、`x-api-key` 等）会交由后续脱敏阶段自动遮蔽。
 */
export const serializeRequest: LogSerializer = (value: unknown): unknown => {
  if (!(value instanceof Request)) return value;
  return {
    method: value.method,
    url: value.url,
    headers: serializeHeaders(value.headers),
  };
};

/**
 * Web 标准 `Response` 序列化器：提取 `status`、`statusText`、`headers` 而不消费响应体流。
 */
export const serializeResponse: LogSerializer = (value: unknown): unknown => {
  if (!(value instanceof Response)) return value;
  return {
    status: value.status,
    statusText: value.statusText,
    headers: serializeHeaders(value.headers),
  };
};
