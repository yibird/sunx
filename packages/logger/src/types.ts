import type { LogContext, Logger, LogLevel } from "@sunxjs/core";
import type { ActiveLogLevel } from "./levels.ts";

/** 扁平 JSON 输出中被框架保护的顶层保留字段集合。 */
export const RESERVED_LOG_FIELDS = Object.freeze([
  "timestamp",
  "level",
  "message",
  "event",
  "package",
  "traceId",
  "spanId",
  "requestId",
  "error",
] as const);

export type ReservedLogField = (typeof RESERVED_LOG_FIELDS)[number];

/** 保留字段与业务上下文字段键冲突时的处置策略。 */
export type CollisionStrategy = "prefix" | "drop";

/** W3C Trace Context 解析与生成结果。 */
export interface TraceContext {
  readonly version: string;
  readonly traceId: string;
  readonly spanId: string;
  readonly parentSpanId?: string;
  readonly traceFlags: string;
}

/** 单条结构化日志记录；流经 Filter、Mask、Format 与 Transport 的核心不可变数据结构。 */
export interface LogEntry {
  readonly timestamp: string;
  readonly level: ActiveLogLevel;
  readonly message: string;
  readonly event?: string;
  readonly package?: string;
  readonly traceId?: string;
  readonly spanId?: string;
  readonly requestId?: string;
  readonly error?: unknown;
  /** 除保留顶层字段以外的业务上下文字段。 */
  readonly context: Readonly<Record<string, unknown>>;
  /**
   * 业务上下文中与保留字段发生键冲突而被保护隔离的原字段。
   * 扁平序列化时会按 `collisionStrategy`（默认加 `ctx_` 前缀）展开，确保既不覆盖保留字段又不丢数据。
   */
  readonly collisions?: Readonly<Record<string, unknown>>;
}

/** 将结构化日志记录渲染为单条输出文本（不含末尾换行符）。 */
export type LogFormat = (entry: LogEntry) => string;

/** 日志过滤器：返回 `LogEntry`（可修改）以放行，返回 `undefined` 以丢弃该条日志。 */
export type LogFilter = (entry: LogEntry) => LogEntry | undefined;

/** 字段级序列化器：将特定字段（如 `error`、`req`、`res`）投影为可安全序列化的纯数据。 */
export type LogSerializer = (value: unknown) => unknown;

/** 动态上下文提供器：每次实际输出日志时调用（可用于 3 行桥接 OpenTelemetry `trace.getActiveSpan()`）。 */
export type LogContextProvider = () => LogContext | undefined;

/** 自定义脱敏替换回调。 */
export type LogMaskCensor = (value: unknown, path: string, key: string) => unknown;

/** 敏感字段脱敏配置。 */
export interface LogMaskOptions {
  /** 是否包含内置常见敏感字段（如 `password`、`token`、`authorization`、`cookie` 等），默认 `true`。 */
  readonly includeDefaults?: boolean;
  /** 追加敏感字段名（大小写不敏感，精确匹配键名）。 */
  readonly fields?: readonly string[];
  /** 点分路径或通配路径匹配（如 `"headers.x-api-key"`、`"users.*.password"`、`"*.secret"`）。 */
  readonly paths?: readonly string[];
  /** 匹配键名的正则表达式列表（自动规范化处理 `g`/`y` 标志避免有状态偏移）。 */
  readonly patterns?: readonly RegExp[];
  /** 脱敏替换值，默认 `"[REDACTED]"`。 */
  readonly replacement?: string;
  /** 自定义脱敏回调；提供后优先于 `replacement`（适合手机号/卡号部分脱敏）。 */
  readonly censor?: LogMaskCensor;
}

/** 日志值安全清洗边界，防止循环引用、超深对象或超大字段打爆日志管道。 */
export interface LogSanitizeOptions {
  /** 对象/数组最大递归深度，默认 `8`。 */
  readonly maxDepth?: number;
  /** 单字符串最大字符长度，超出截断并追加 `...[truncated]`，默认 `16384`。 */
  readonly maxStringLength?: number;
  /** 单数组/Set 最大保留元素数，默认 `100`。 */
  readonly maxArrayLength?: number;
  /** 单对象/Map 最大保留键数，默认 `100`。 */
  readonly maxKeys?: number;
}

/** 传输器内部异常回调。 */
export type LoggerErrorHandler = (error: unknown, source: string) => void;

/** 日志输出端（Transport）协议。 */
export interface LogTransport {
  /** 传输器标识名，用于诊断与错误归属。 */
  readonly name?: string;
  /** 可选的单端最低输出级别（例如仅把 `error` 写入告警文件）。 */
  readonly level?: LogLevel;
  /** 可选的单端格式化器（覆盖 Logger 全局默认 `format`）。 */
  readonly format?: LogFormat;
  /** 写入单条已格式化日志；实现异常会被 Logger 隔离。 */
  write(formatted: string, entry: LogEntry): void | Promise<void>;
  /** 将缓冲日志刷出到底层目标。 */
  flush?(): void | Promise<void>;
  /** 刷盘并释放文件句柄/定时器等资源；要求幂等。 */
  close?(): void | Promise<void>;
}

/** 结构化 Logger 配置选项。 */
export interface StructuredLoggerOptions {
  /** 全局初始日志级别，默认 `"info"`。 */
  readonly level?: LogLevel;
  /** 按 `package` 字段细粒度覆盖日志级别（例如 `{ queue: "debug" }`）。 */
  readonly packageLevels?: Readonly<Record<string, LogLevel>>;
  /** 附加到所有日志的静态基础字段（如 `{ service: "order-api", env: "prod" }`）。 */
  readonly base?: LogContext;
  /** 默认格式化器；缺省为扁平 `jsonFormat()`。 */
  readonly format?: LogFormat;
  /**
   * 输出传输器列表；缺省时使用单个 `ConsoleTransport`。
   * 显式传入空数组 `[]` 可静默所有输出（适合基准测试或自定义拦截）。
   */
  readonly transports?: readonly LogTransport[];
  /** 动态上下文提供器列表（如读取 OpenTelemetry 活跃 Span）。 */
  readonly contextProviders?: readonly LogContextProvider[];
  /** 是否自动读取内置 `AsyncLocalStorage` 上下文，默认 `true`。 */
  readonly useAsyncContext?: boolean;
  /** 字段序列化器映射；`error` 缺省时自动使用内置 `serializeError`。 */
  readonly serializers?: Readonly<Record<string, LogSerializer>>;
  /** 顺序执行的日志过滤器列表（脱敏前执行）。 */
  readonly filters?: readonly LogFilter[];
  /** 敏感字段脱敏配置；传 `false` 关闭脱敏，缺省启用内置默认敏感字段集。 */
  readonly mask?: boolean | LogMaskOptions;
  /** 循环引用、最大深度与截断保护配置。 */
  readonly sanitize?: LogSanitizeOptions;
  /** 时间戳生成函数；缺省返回 ISO 8601 UTC 字符串。 */
  readonly timestamp?: () => string;
  /** 内部非致命错误处理器（如 Filter/Serializer/Transport 异常）；缺省静默隔离。 */
  readonly onError?: LoggerErrorHandler;
}

/** 预编译字段模板可选的静态值类型提示，用于跳过运行期多态 `typeof` 分派。 */
export type LogTemplateFieldType = "string" | "number" | "boolean" | "unknown";

/** 模板字段规格：支持纯键名（通用类型）或 `[键名, 值类型]` 元组（强类型 + 零多态分派）。 */
export type LogTemplateFieldSpec = string | readonly [key: string, type: LogTemplateFieldType];

/** 由单个字段规格推导对应的位置参数类型。 */
export type LogTemplateSlotValue<S> = S extends readonly [string, "string"]
  ? string | undefined
  : S extends readonly [string, "number"]
    ? number | undefined
    : S extends readonly [string, "boolean"]
      ? boolean | undefined
      : unknown;

/** 由模板字段规格元组推导的位置参数元组类型（支持省略尾部或传入 `undefined` 以跳过该字段）。 */
export type LogTemplateValues<TFields extends readonly LogTemplateFieldSpec[]> = {
  readonly [K in keyof TFields]?: LogTemplateSlotValue<TFields[K]>;
};

/**
 * 生产级结构化 Logger，完全兼容 `@sunxjs/core` 的 `Logger` 接口，
 * 并补充动态调级、按包调级、刷盘、优雅关闭与 `AsyncDisposable` 能力。
 */
export interface StructuredLogger extends Logger {
  /** 当前生效的日志级别。 */
  readonly level: LogLevel;
  /** 该 Logger 实例是否已关闭。 */
  readonly closed: boolean;
  /** 返回携带额外静态上下文的子 Logger，共享根实例的动态级别、管线与传输器。 */
  child(context: LogContext): StructuredLogger;
  /**
   * 预编译高频固定字段模板（固定消息），返回零临时 `context` 对象分配的位置参数发射器。
   * 传入 `undefined` 的位置参数会在输出中省略；完整支持动态调级、脱敏、清洗与 ALS 追踪。
   */
  template<const TFields extends readonly LogTemplateFieldSpec[]>(
    level: ActiveLogLevel,
    message: string,
    fields: TFields,
    staticFields?: LogContext,
  ): (...values: LogTemplateValues<TFields>) => void;
  /**
   * 预编译高频固定字段模板（动态消息）：返回函数的首参为 `message`，其余按位置对应 `fields`。
   */
  template<const TFields extends readonly LogTemplateFieldSpec[]>(
    level: ActiveLogLevel,
    fields: TFields,
    staticFields?: LogContext,
  ): (message: string, ...values: LogTemplateValues<TFields>) => void;
  /** 运行时动态修改全局日志级别（对所有已创建的 `child()` 即时生效）。 */
  setLevel(level: LogLevel): void;
  /** 运行时动态修改或清除指定 `package` 的日志级别覆盖。 */
  setPackageLevel(packageName: string, level: LogLevel | undefined): void;
  /** 检查指定级别（及可选包名）当前是否会实际产出日志。 */
  isLevelEnabled(level: ActiveLogLevel, packageName?: string): boolean;
  /** 读取当前所有 `contextProviders` 合并后的动态上下文（供 HTTP/Queue 中间件复用外层 OTel Span）。 */
  readProviderContext(): LogContext | undefined;
  /** 刷新所有支持 `flush()` 的传输器缓冲。 */
  flush(): Promise<void>;
  /** 刷盘并关闭所有传输器（幂等）；关闭后的日志调用静默忽略。 */
  close(): Promise<void>;
  /** `close()` 的别名，兼容 `@sunxjs/core` `Disposable` 资源释放约定（幂等）。 */
  dispose(): Promise<void>;
  /** 标准异步资源释放钩子（支持 `await using logger = createStructuredLogger(...)`）。 */
  [Symbol.asyncDispose](): Promise<void>;
}
