import { SQL } from "bun";
import { SqlConfigurationError } from "./errors.ts";
import { bindSqlHandle, unwrapSql } from "./handles.ts";

/** 支持的数据库适配器标识。 */
export type SqlAdapter = "postgres" | "mysql" | "mariadb" | "sqlite" | "unknown";

/** 观测钩子记录的 SQL 操作类型。 */
export type SqlOperation =
  "query" | "unsafe" | "file" | "transaction" | "savepoint" | "distributed" | "connect" | "close";

/** SQL 操作执行结果状态。 */
export type SqlOperationOutcome = "ok" | "error" | "cancelled";

/**
 * 单次 SQL 操作的观测载荷。
 * 遵循安全与低基数原则：`statement` 经过脱敏，绝不包含绑定参数值。
 */
export interface SqlObservation {
  readonly operation: SqlOperation;
  readonly adapter: SqlAdapter;
  readonly outcome: SqlOperationOutcome;
  readonly durationMs: number;
  readonly connection?: string;
  /** 脱敏后的 SQL 语句骨架（或 `file()` 的文件名）；绝不包含绑定参数值。 */
  readonly statement?: string;
  /** SQL 首关键字（如 `SELECT`、`INSERT`、`UPDATE`、`DELETE`）。 */
  readonly command?: string;
  /** 返回行数或影响行数（仅成功时尽力从结果元数据读取）。 */
  readonly rowCount?: number;
  readonly error?: unknown;
}

/** 旁路观测钩子；同步异常与异步 Promise 拒绝都会被安全隔离。 */
export interface SqlObserver {
  onOperation(observation: SqlObservation): void | Promise<void>;
}

/** `traceSql()` 可选配置。 */
export interface TraceSqlOptions {
  /** 单个观测钩子。 */
  readonly observer?: SqlObserver;
  /** 多个观测钩子（与 `observer` 合并按顺序触发，彼此错误隔离）。 */
  readonly observers?: readonly SqlObserver[];
  /** 可选连接名称（附加到观测载荷 `connection` 字段）。 */
  readonly name?: string;
  /** 自定义 SQL 脱敏函数；默认使用内置 `sanitizeSql()`。 */
  readonly sanitize?: (sql: string) => string;
  /** 脱敏语句最大长度，默认 `1024`。 */
  readonly maxStatementLength?: number;
}

const DEFAULT_MAX_STATEMENT_LENGTH = 1024;
const KNOWN_ADAPTERS = new Set<SqlAdapter>(["postgres", "mysql", "mariadb", "sqlite"]);

const TELEMETRY_ATTACH = Symbol.for("sunx:telemetry:attach");
const TELEMETRY_SOURCE = Symbol.for("sunx:telemetry:source");

function isObjectLike(value: unknown): value is Record<PropertyKey, unknown> {
  return value !== null && (typeof value === "object" || typeof value === "function");
}

function isTemplateStringsArray(value: unknown): value is TemplateStringsArray {
  return Array.isArray(value) && "raw" in value && Array.isArray((value as { raw: unknown }).raw);
}

function isIdentifierChar(ch: number): boolean {
  return (
    (ch >= 48 && ch <= 57) || // 0-9
    (ch >= 65 && ch <= 90) || // A-Z
    (ch >= 97 && ch <= 122) || // a-z
    ch === 95 || // _
    ch === 36 // $
  );
}

function isDigit(ch: number): boolean {
  return ch >= 48 && ch <= 57;
}

function isWhitespace(ch: number): boolean {
  return ch === 32 || ch === 9 || ch === 10 || ch === 13 || ch === 12 || ch === 11;
}

function matchDollarTag(sql: string, start: number): string | undefined {
  if (sql.charCodeAt(start) !== 36) return undefined;
  let i = start + 1;
  if (i < sql.length && sql.charCodeAt(i) === 36) return "$$";
  if (i >= sql.length) return undefined;
  const first = sql.charCodeAt(i);
  const validFirst =
    (first >= 65 && first <= 90) || (first >= 97 && first <= 122) || first === 95 || first >= 128;
  if (!validFirst) return undefined;
  i += 1;
  while (i < sql.length) {
    const ch = sql.charCodeAt(i);
    if (ch === 36) {
      return sql.slice(start, i + 1);
    }
    if (!isIdentifierChar(ch) && ch < 128) return undefined;
    i += 1;
  }
  return undefined;
}

function truncateStatement(text: string, maxLength: number): string {
  if (text.length <= maxLength) return text;
  if (maxLength <= 3) return text.slice(0, maxLength);
  return `${text.slice(0, maxLength - 3)}...`;
}

/**
 * 脱敏 SQL 文本：移除注释、将字符串/美元引用字面量替换为 `'?'`、将独立数字字面量替换为 `?`，
 * 同时保留双引号/反引号标识符并折叠空白字符，避免在日志或追踪中泄露敏感参数。
 */
export function sanitizeSql(query: string, maxLength = DEFAULT_MAX_STATEMENT_LENGTH): string {
  if (typeof query !== "string") return "";
  if (!Number.isInteger(maxLength) || maxLength <= 0) {
    throw new SqlConfigurationError("sanitizeSql maxLength must be a positive integer.");
  }

  let out = "";
  let pendingSpace = false;
  let i = 0;
  const len = query.length;

  const pushSpace = (): void => {
    if (out.length > 0) pendingSpace = true;
  };

  const pushText = (text: string): void => {
    if (pendingSpace) {
      out += " ";
      pendingSpace = false;
    }
    out += text;
  };

  while (i < len) {
    const ch = query.charCodeAt(i);
    const next = i + 1 < len ? query.charCodeAt(i + 1) : -1;

    // 空白折叠
    if (isWhitespace(ch)) {
      pushSpace();
      i += 1;
      continue;
    }

    // 单行注释 -- ...
    if (ch === 45 && next === 45) {
      i += 2;
      while (i < len && query.charCodeAt(i) !== 10) i += 1;
      pushSpace();
      continue;
    }

    // 块注释 /* ... */
    if (ch === 47 && next === 42) {
      i += 2;
      while (i + 1 < len && !(query.charCodeAt(i) === 42 && query.charCodeAt(i + 1) === 47)) {
        i += 1;
      }
      i = i + 1 < len ? i + 2 : len;
      pushSpace();
      continue;
    }

    // 单引号字符串字面量 '...'
    if (ch === 39) {
      i += 1;
      while (i < len) {
        const cur = query.charCodeAt(i);
        if (cur === 92 && i + 1 < len) {
          i += 2;
          continue;
        }
        if (cur === 39) {
          if (i + 1 < len && query.charCodeAt(i + 1) === 39) {
            i += 2;
            continue;
          }
          i += 1;
          break;
        }
        i += 1;
      }
      pushText("'?'");
      continue;
    }

    // 双引号 / 反引号标识符，原样保留
    if (ch === 34 || ch === 96) {
      const quote = ch;
      const start = i;
      i += 1;
      while (i < len) {
        const cur = query.charCodeAt(i);
        if (cur === quote) {
          if (i + 1 < len && query.charCodeAt(i + 1) === quote) {
            i += 2;
            continue;
          }
          i += 1;
          break;
        }
        i += 1;
      }
      pushText(query.slice(start, i));
      continue;
    }

    // PostgreSQL 美元引用字符串 $$...$$ / $tag$...$tag$
    if (ch === 36) {
      const tag = matchDollarTag(query, i);
      if (tag !== undefined) {
        const closeIdx = query.indexOf(tag, i + tag.length);
        i = closeIdx === -1 ? len : closeIdx + tag.length;
        pushText("'?'");
        continue;
      }
    }

    // 独立数字字面量（不紧跟标识符字符之后）
    const prev = i > 0 ? query.charCodeAt(i - 1) : -1;
    if (isDigit(ch) && !isIdentifierChar(prev)) {
      i += 1;
      if (ch === 48 && i < len && (query.charCodeAt(i) === 120 || query.charCodeAt(i) === 88)) {
        i += 1;
        while (i < len && isIdentifierChar(query.charCodeAt(i))) i += 1;
      } else {
        while (i < len && isDigit(query.charCodeAt(i))) i += 1;
        if (
          i < len &&
          query.charCodeAt(i) === 46 &&
          i + 1 < len &&
          isDigit(query.charCodeAt(i + 1))
        ) {
          i += 1;
          while (i < len && isDigit(query.charCodeAt(i))) i += 1;
        }
        if (i < len && (query.charCodeAt(i) === 101 || query.charCodeAt(i) === 69)) {
          let exp = i + 1;
          if (exp < len && (query.charCodeAt(exp) === 43 || query.charCodeAt(exp) === 45)) {
            exp += 1;
          }
          if (exp < len && isDigit(query.charCodeAt(exp))) {
            i = exp + 1;
            while (i < len && isDigit(query.charCodeAt(i))) i += 1;
          }
        }
      }
      pushText("?");
      continue;
    }

    pushText(query[i]!);
    i += 1;
  }

  return truncateStatement(out, maxLength);
}

/** 安全识别 `Bun.SQL` 实例所使用的适配器类型。 */
export function detectSqlAdapter(sql: SQL): SqlAdapter {
  const options = (sql as { readonly options?: { readonly adapter?: unknown } }).options;
  const adapter = options?.adapter;
  if (typeof adapter === "string" && KNOWN_ADAPTERS.has(adapter as SqlAdapter)) {
    return adapter as SqlAdapter;
  }
  return "unknown";
}

/** 规范化并合并单个或多个观测器。 */
export function normalizeSqlObservers(
  observer?: SqlObserver,
  observers?: readonly SqlObserver[],
): readonly SqlObserver[] {
  const result: SqlObserver[] = [];
  if (observer !== undefined) {
    const candidate: unknown = observer;
    if (!isObjectLike(candidate) || typeof candidate.onOperation !== "function") {
      throw new SqlConfigurationError("SQL observer must implement onOperation().");
    }
    result.push(observer);
  }
  if (observers !== undefined) {
    if (!Array.isArray(observers)) {
      throw new SqlConfigurationError("SQL observers must be an array.");
    }
    for (const item of observers) {
      const candidate: unknown = item;
      if (!isObjectLike(candidate) || typeof candidate.onOperation !== "function") {
        throw new SqlConfigurationError("Each SQL observer must implement onOperation().");
      }
      result.push(item);
    }
  }
  return result;
}

function emitSqlObservation(observers: readonly SqlObserver[], observation: SqlObservation): void {
  for (const observer of observers) {
    try {
      const result = observer.onOperation(observation);
      if (
        result !== null &&
        result !== undefined &&
        typeof (result as PromiseLike<unknown>).then === "function"
      ) {
        Promise.resolve(result).catch(() => {});
      }
    } catch {
      // 观测钩子不得影响 SQL 主流程。
    }
  }
}

function extractCommand(statement: string | undefined, result?: unknown): string | undefined {
  if (result !== null && typeof result === "object" && "command" in result) {
    const cmd = (result as { readonly command?: unknown }).command;
    if (typeof cmd === "string" && cmd.length > 0) return cmd.toUpperCase();
  }
  if (!statement) return undefined;
  const match = /^[A-Za-z]+/.exec(statement);
  return match ? match[0].toUpperCase() : undefined;
}

function extractRowCount(result: unknown): number | undefined {
  if (result === null || typeof result !== "object") return undefined;
  if ("count" in result) {
    const count = (result as { readonly count?: unknown }).count;
    if (typeof count === "number" && Number.isFinite(count) && count >= 0) return count;
  }
  if (Array.isArray(result)) return result.length;
  return undefined;
}

function isCancelledError(error: unknown, wasCancelled: boolean): boolean {
  if (wasCancelled) return true;
  if (error !== null && typeof error === "object" && "code" in error) {
    const code = (error as { readonly code?: unknown }).code;
    return typeof code === "string" && code.endsWith("QUERY_CANCELLED");
  }
  return false;
}

interface TraceRuntime {
  readonly observers: SqlObserver[];
  readonly adapter: SqlAdapter;
  readonly connection: string | undefined;
  readonly sanitize: (sql: string) => string;
}

function buildObservation(
  runtime: TraceRuntime,
  operation: SqlOperation,
  outcome: SqlOperationOutcome,
  startedAt: number,
  extra?: {
    readonly statement?: string;
    readonly command?: string;
    readonly rowCount?: number;
    readonly error?: unknown;
  },
): SqlObservation {
  const durationMs = Math.max(0, performance.now() - startedAt);
  return {
    operation,
    adapter: runtime.adapter,
    outcome,
    durationMs,
    ...(runtime.connection === undefined ? {} : { connection: runtime.connection }),
    ...(extra?.statement === undefined ? {} : { statement: extra.statement }),
    ...(extra?.command === undefined ? {} : { command: extra.command }),
    ...(extra?.rowCount === undefined ? {} : { rowCount: extra.rowCount }),
    ...(extra?.error === undefined ? {} : { error: extra.error }),
  };
}

function wrapQuery<T>(
  query: SQL.Query<T>,
  runtime: TraceRuntime,
  operation: "query" | "unsafe" | "file",
  statement: string,
): SQL.Query<T> {
  let startedAt: number | undefined;
  let settled = false;
  let wasCancelled = false;
  let observedPromise: Promise<T & SQL.ResultMetadata> | undefined;

  const ensureStarted = (): number => {
    if (startedAt === undefined) {
      startedAt = performance.now();
    }
    return startedAt;
  };

  const finishOk = (value: T & SQL.ResultMetadata): void => {
    if (settled) return;
    settled = true;
    const t0 = ensureStarted();
    emitSqlObservation(
      runtime.observers,
      buildObservation(runtime, operation, "ok", t0, {
        statement,
        command: extractCommand(operation === "file" ? undefined : statement, value),
        rowCount: extractRowCount(value),
      }),
    );
  };

  const finishError = (error: unknown): void => {
    if (settled) return;
    settled = true;
    const t0 = ensureStarted();
    const outcome: SqlOperationOutcome = isCancelledError(error, wasCancelled)
      ? "cancelled"
      : "error";
    emitSqlObservation(
      runtime.observers,
      buildObservation(runtime, operation, outcome, t0, {
        statement,
        command: extractCommand(operation === "file" ? undefined : statement),
        error,
      }),
    );
  };

  const ensureObservedPromise = (): Promise<T & SQL.ResultMetadata> => {
    if (observedPromise === undefined) {
      ensureStarted();
      observedPromise = query.then(
        (value) => {
          finishOk(value);
          return value;
        },
        (error: unknown) => {
          finishError(error);
          throw error;
        },
      );
    }
    return observedPromise;
  };

  const proxy = new Proxy(query, {
    get(target, prop, _receiver) {
      if (prop === "then") {
        return (
          onFulfilled?: ((value: T & SQL.ResultMetadata) => unknown) | null,
          onRejected?: ((reason: unknown) => unknown) | null,
        ) => ensureObservedPromise().then(onFulfilled, onRejected);
      }
      if (prop === "catch") {
        return (onRejected?: ((reason: unknown) => unknown) | null) =>
          ensureObservedPromise().catch(onRejected);
      }
      if (prop === "finally") {
        return (onFinally?: (() => void) | null) => ensureObservedPromise().finally(onFinally);
      }
      if (prop === "execute") {
        return () => {
          ensureStarted();
          target.execute();
          ensureObservedPromise().catch(() => {});
          return proxy;
        };
      }
      if (prop === "cancel") {
        return () => {
          wasCancelled = true;
          target.cancel();
          return proxy;
        };
      }
      if (prop === "simple" || prop === "raw" || prop === "values") {
        return () => {
          (target[prop] as () => SQL.Query<T>).call(target);
          return proxy;
        };
      }
      if (prop === "readable" || prop === "writable") {
        return () => {
          ensureStarted();
          const stream = (target[prop] as () => unknown).call(target);
          ensureObservedPromise().catch(() => {});
          return stream;
        };
      }
      const value = Reflect.get(target, prop, target);
      return typeof value === "function" ? value.bind(target) : value;
    },
  });

  return proxy;
}

function wrapClient<T extends SQL>(client: T, runtime: TraceRuntime): T {
  const wrapScopedCallback = (
    operation: "transaction" | "distributed" | "savepoint",
    rawMethod: (...args: unknown[]) => Promise<unknown>,
    args: unknown[],
  ): Promise<unknown> => {
    const fnIndex = typeof args[0] === "function" ? 0 : typeof args[1] === "function" ? 1 : -1;
    if (fnIndex === -1) {
      return Reflect.apply(rawMethod, client, args) as Promise<unknown>;
    }
    if (runtime.observers.length === 0) {
      return Reflect.apply(rawMethod, client, args) as Promise<unknown>;
    }
    const userFn = args[fnIndex] as (scoped: SQL) => unknown;
    const nextArgs = args.slice();
    nextArgs[fnIndex] = (scopedClient: SQL) => userFn(wrapClient(scopedClient, runtime));
    const startedAt = performance.now();
    return Promise.resolve()
      .then(() => Reflect.apply(rawMethod, client, nextArgs))
      .then(
        (result) => {
          emitSqlObservation(
            runtime.observers,
            buildObservation(runtime, operation, "ok", startedAt),
          );
          return result;
        },
        (error: unknown) => {
          emitSqlObservation(
            runtime.observers,
            buildObservation(runtime, operation, "error", startedAt, { error }),
          );
          throw error;
        },
      );
  };

  const proxy = new Proxy(client, {
    apply(target, _thisArg, args) {
      if (!isTemplateStringsArray(args[0]) || runtime.observers.length === 0) {
        // 辅助参数或无观测器时零额外开销直通原生 Bun.SQL。
        return Reflect.apply(target as (...a: unknown[]) => unknown, target, args);
      }
      // 直接从模板静态片段拼装骨架，绝不读取或序列化绑定参数值
      const skeleton = args[0].join("?");
      const sanitized = runtime.sanitize(skeleton);
      const query = Reflect.apply(target as (...a: unknown[]) => SQL.Query<unknown>, target, args);
      return wrapQuery(query, runtime, "query", sanitized);
    },
    get(target, prop, _receiver) {
      if (prop === "unsafe") {
        return (text: string, values?: unknown[] | Record<string, unknown>) => {
          const query = target.unsafe(text, values);
          if (runtime.observers.length === 0) return query;
          const sanitized = runtime.sanitize(String(text));
          return wrapQuery(query, runtime, "unsafe", sanitized);
        };
      }
      if (prop === "file") {
        return (filename: string, values?: unknown[] | Record<string, unknown>) => {
          const query = target.file(filename, values);
          if (runtime.observers.length === 0) return query;
          return wrapQuery(query, runtime, "file", String(filename));
        };
      }
      if (prop === "begin" || prop === "transaction") {
        const rawMethod = Reflect.get(target, prop, target) as (
          ...a: unknown[]
        ) => Promise<unknown>;
        return (...args: unknown[]) => wrapScopedCallback("transaction", rawMethod, args);
      }
      if (prop === "beginDistributed" || prop === "distributed") {
        const rawMethod = Reflect.get(target, prop, target) as (
          ...a: unknown[]
        ) => Promise<unknown>;
        return (...args: unknown[]) => wrapScopedCallback("distributed", rawMethod, args);
      }
      if (prop === "savepoint") {
        const rawMethod = Reflect.get(target, prop, target) as (
          ...a: unknown[]
        ) => Promise<unknown>;
        return (...args: unknown[]) => wrapScopedCallback("savepoint", rawMethod, args);
      }
      if (prop === "reserve") {
        return async (options?: { signal?: AbortSignal }) => {
          const reserved = await target.reserve(options);
          return runtime.observers.length === 0 ? reserved : wrapClient(reserved, runtime);
        };
      }
      if (prop === "connect") {
        return async () => {
          if (runtime.observers.length === 0) {
            const connected = await target.connect();
            return connected === target ? proxy : connected;
          }
          const startedAt = performance.now();
          try {
            const connected = await target.connect();
            emitSqlObservation(
              runtime.observers,
              buildObservation(runtime, "connect", "ok", startedAt),
            );
            return connected === target ? proxy : wrapClient(connected, runtime);
          } catch (error) {
            emitSqlObservation(
              runtime.observers,
              buildObservation(runtime, "connect", "error", startedAt, { error }),
            );
            throw error;
          }
        };
      }
      if (prop === "close" || prop === "end") {
        return async (options?: { timeout?: number }) => {
          if (runtime.observers.length === 0) {
            await target.close(options);
            return;
          }
          const startedAt = performance.now();
          try {
            await target.close(options);
            emitSqlObservation(
              runtime.observers,
              buildObservation(runtime, "close", "ok", startedAt),
            );
          } catch (error) {
            emitSqlObservation(
              runtime.observers,
              buildObservation(runtime, "close", "error", startedAt, { error }),
            );
            throw error;
          }
        };
      }

      const value = Reflect.get(target, prop, target);
      return typeof value === "function" ? value.bind(target) : value;
    },
  });

  return bindSqlHandle(proxy, client);
}

export interface AttachableTracedSql {
  readonly sql: SQL;
  attachObserver(observer: SqlObserver): void;
}

/**
 * 创建支持运行时挂载观测器的 `Bun.SQL` 代理：空观测器列表下跳过脱敏、计时与查询包裹。
 * @internal 供 `SqlModule` + `SqlManager[Symbol.for("sunx:telemetry:attach")]` 使用。
 */
export function createAttachableTracedSql(
  sql: SQL,
  options: TraceSqlOptions = {},
): AttachableTracedSql {
  const observers = [...normalizeSqlObservers(options.observer, options.observers)];
  if (options.sanitize !== undefined && typeof options.sanitize !== "function") {
    throw new SqlConfigurationError("traceSql() sanitize must be a function.");
  }
  const maxLength = options.maxStatementLength ?? DEFAULT_MAX_STATEMENT_LENGTH;
  if (!Number.isInteger(maxLength) || maxLength <= 0) {
    throw new SqlConfigurationError("traceSql() maxStatementLength must be a positive integer.");
  }
  const sanitize = options.sanitize ?? ((query: string) => sanitizeSql(query, maxLength));
  const rawSql = unwrapSql(sql) ?? sql;
  const sources = new Set<unknown>();
  for (const obs of observers) {
    const source = (obs as unknown as Record<PropertyKey, unknown>)[TELEMETRY_SOURCE];
    if (source !== undefined) sources.add(source);
  }
  const runtime: TraceRuntime = {
    observers,
    adapter: detectSqlAdapter(rawSql),
    connection: options.name,
    sanitize,
  };
  const wrapped = wrapClient(rawSql, runtime);
  return {
    sql: wrapped,
    attachObserver(observer: SqlObserver): void {
      const candidate: unknown = observer;
      if (!isObjectLike(candidate) || typeof candidate.onOperation !== "function") {
        throw new SqlConfigurationError("SQL observer must implement onOperation().");
      }
      const source = candidate[TELEMETRY_SOURCE];
      if (source !== undefined) {
        if (sources.has(source)) return;
        sources.add(source);
      } else if (observers.includes(observer)) {
        return;
      }
      observers.push(observer);
    },
  };
}

export { TELEMETRY_ATTACH };

/**
 * 为 `Bun.SQL` 实例包裹旁路查询/事务/生命周期追踪代理，并保持 `instanceof SQL === true`。
 * 未提供任何观测器时直接返回原实例，零额外开销。
 */
export function traceSql(sql: SQL, options: TraceSqlOptions = {}): SQL {
  if (sql === null || sql === undefined || (typeof sql !== "object" && typeof sql !== "function")) {
    throw new SqlConfigurationError("traceSql() requires a Bun.SQL instance.");
  }
  const observers = [...normalizeSqlObservers(options.observer, options.observers)];
  if (observers.length === 0) {
    return sql;
  }
  if (options.sanitize !== undefined && typeof options.sanitize !== "function") {
    throw new SqlConfigurationError("traceSql() sanitize must be a function.");
  }
  const maxLength = options.maxStatementLength ?? DEFAULT_MAX_STATEMENT_LENGTH;
  if (!Number.isInteger(maxLength) || maxLength <= 0) {
    throw new SqlConfigurationError("traceSql() maxStatementLength must be a positive integer.");
  }
  const sanitize = options.sanitize ?? ((query: string) => sanitizeSql(query, maxLength));
  const rawSql = unwrapSql(sql) ?? sql;
  const runtime: TraceRuntime = {
    observers,
    adapter: detectSqlAdapter(rawSql),
    connection: options.name,
    sanitize,
  };
  return wrapClient(rawSql, runtime);
}
