import { createToken } from "./token.ts";

export type LogLevel = "debug" | "info" | "warn" | "error" | "silent";
export type LogContext = Readonly<Record<string, unknown>>;

/**
 * Core 使用的日志抽象。自定义实现可直接通过 `ApplicationOptions.logger` 注入；
 * `error` 的第二个参数是原始错误对象，便于保留堆栈。实现抛错不得影响应用运行。
 */
export interface Logger {
  readonly level: LogLevel;
  debug(message: string, context?: LogContext): void;
  info(message: string, context?: LogContext): void;
  warn(message: string, context?: LogContext): void;
  error(message: string, error?: unknown, context?: LogContext): void;
  /** 返回带有附加上下文的子 Logger；后续调用合并上下文，调用处的字段优先。 */
  child(context: LogContext): Logger;
}

/**
 * 为集成包建立稳定的 `package` 字段。自定义 Logger 的 `child()` 抛错时退回原实例，
 * 日志永远不影响运行时行为。跨包约定见根目录 `design/conventions.md`。
 */
export function packageLogger(logger: Logger, packageName: string): Logger {
  try {
    return logger.child({ package: packageName });
  } catch {
    return logger;
  }
}

export interface LoggerOptions {
  /** 低于该级别的日志被丢弃，默认 `info`；`silent` 关闭全部输出。 */
  readonly level?: LogLevel;
  /** 测试或接入其他输出端时可替换 console；默认使用全局 console。 */
  readonly console?: Pick<Console, "debug" | "info" | "warn" | "error">;
}

const LEVELS: Record<LogLevel, number> = { debug: 10, info: 20, warn: 30, error: 40, silent: 100 };

/** 判断对象是否包含任意自有可枚举属性，避免创建临时 keys 数组。 */
function hasOwnKeys(record: LogContext | undefined): boolean {
  if (!record) return false;
  for (const _ in record) {
    if (Object.hasOwn(record, _)) return true;
  }
  return false;
}

/** 创建基于 console 的默认 Logger；不会缓存或异步排队日志。 */
export function createLogger(options: LoggerOptions = {}): Logger {
  const level: LogLevel = options.level ?? "info";
  if (!Object.hasOwn(LEVELS, level)) {
    throw new RangeError(
      `Invalid log level "${String(level)}"; expected debug, info, warn, error or silent.`,
    );
  }
  const threshold = LEVELS[level];
  const output = options.console ?? console;
  const enabled = (candidate: Exclude<LogLevel, "silent">): boolean =>
    LEVELS[candidate] >= threshold;

  const build = (context: LogContext, contextHasKeys: boolean): Logger => {
    const write = (
      candidate: Exclude<LogLevel, "silent">,
      message: string,
      details?: LogContext,
    ): void => {
      if (!enabled(candidate)) return;
      const detailsHasKeys = hasOwnKeys(details);
      if (!contextHasKeys && !detailsHasKeys) {
        try {
          output[candidate](message);
        } catch {
          // 日志输出端异常不得中断业务运行。
        }
        return;
      }
      // 仅在存在上下文字段时合并对象，减少高频无上下文日志的堆分配。
      const payload = contextHasKeys
        ? detailsHasKeys
          ? { ...context, ...details }
          : { ...context }
        : { ...details };
      try {
        output[candidate](message, payload);
      } catch {
        // 日志输出端异常不得中断业务运行。
      }
    };
    return {
      level,
      debug: (message, details) => write("debug", message, details),
      info: (message, details) => write("info", message, details),
      warn: (message, details) => write("warn", message, details),
      error(message, error, details) {
        if (!enabled("error")) return;
        const detailsHasKeys = hasOwnKeys(details);
        if (!contextHasKeys && !detailsHasKeys && error === undefined) {
          try {
            output.error(message);
          } catch {
            // 日志输出端异常不得中断业务运行。
          }
          return;
        }
        const payload: Record<string, unknown> = contextHasKeys
          ? detailsHasKeys
            ? { ...context, ...details }
            : { ...context }
          : detailsHasKeys
            ? { ...details }
            : {};
        if (error !== undefined) payload.error = error;
        try {
          output.error(message, payload);
        } catch {
          // 日志输出端异常不得中断业务运行。
        }
      },
      child: (details) => {
        const merged = { ...context, ...details };
        return build(merged, contextHasKeys || hasOwnKeys(details));
      },
    };
  };

  return build({}, false);
}

/** 注入 Logger 的保留 Token；应用会把它作为所有模块可见的内建 Provider。 */
export const LOGGER = createToken<Logger>("sunx:logger");
