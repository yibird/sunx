import { Database, type SQLQueryBindings, type Statement } from "bun:sqlite";
import { TypeOrmConfigurationError } from "./errors.ts";
import {
  isArray,
  isArrayBuffer,
  isBigInt,
  isBoolean,
  isFiniteNumber,
  isNumber,
  isString,
  isUint8Array,
} from "@sunxjs/core/internal";

export interface BunSqliteDriverOptions {
  readonly readonly?: boolean;
  readonly fileMustExist?: boolean;
  readonly timeout?: number;
  /** 为兼容 better-sqlite3 接口保留，但忽略。 */
  readonly verbose?: unknown;
  /** 为兼容 better-sqlite3 接口保留，但忽略。 */
  readonly nativeBinding?: unknown;
}

export interface BunSqliteRunResult {
  readonly changes: number;
  readonly lastInsertRowid: number | bigint;
}

export interface BunSqliteStatement {
  readonly reader: boolean;
  all(...params: unknown[]): unknown[];
  run(...params: unknown[]): BunSqliteRunResult;
}

/**
 * 检测 SQL 字符串是否包含多条语句（跳过单/双引号字符串、方括号/反引号标识符及 `--` / `/* *\/` 注释）。
 * 与 better-sqlite3 一致，`prepare()` 拒绝包含多条 SQL 语句的字符串。
 */
function hasMultipleStatements(sql: string): boolean {
  let seenStatementEnd = false;
  let i = 0;
  const len = sql.length;

  while (i < len) {
    const ch = sql[i]!;
    const next = i + 1 < len ? sql[i + 1]! : "";

    // 跳过空白
    if (ch <= " ") {
      i++;
      continue;
    }
    // 行注释 -- ...
    if (ch === "-" && next === "-") {
      i += 2;
      while (i < len && sql[i] !== "\n") i++;
      continue;
    }
    // 块注释 /* ... */
    if (ch === "/" && next === "*") {
      i += 2;
      while (i + 1 < len && !(sql[i] === "*" && sql[i + 1] === "/")) i++;
      i += 2;
      continue;
    }

    if (seenStatementEnd) return true;

    // 语句分隔符
    if (ch === ";") {
      seenStatementEnd = true;
      i++;
      continue;
    }
    // 单/双引号或反引号字面量
    if (ch === "'" || ch === '"' || ch === "`") {
      const quote = ch;
      i++;
      while (i < len) {
        if (sql[i] === quote) {
          if (sql[i + 1] === quote) {
            i += 2;
            continue;
          }
          i++;
          break;
        }
        i++;
      }
      continue;
    }
    // SQLite 方括号标识符 [...]
    if (ch === "[") {
      i++;
      while (i < len && sql[i] !== "]") i++;
      i++;
      continue;
    }
    i++;
  }
  return false;
}

function normalizeBinding(value: unknown): SQLQueryBindings {
  if (value === undefined || value === null) return null;
  if (isBoolean(value)) return value ? 1 : 0;
  if (
    isString(value) ||
    isNumber(value) ||
    isBigInt(value) ||
    isUint8Array(value) ||
    isArrayBuffer(value)
  ) {
    return value as SQLQueryBindings;
  }
  if (ArrayBuffer.isView(value)) {
    return new Uint8Array(value.buffer, value.byteOffset, value.byteLength);
  }
  // 与 bunavel 的 BunSqliteDriver 行为一致：对象参数安全绑定为 NULL
  return null;
}

function convertBlobValues(value: unknown): unknown {
  if (value === null || typeof value !== "object") return value;
  if (isUint8Array(value) && !Buffer.isBuffer(value)) {
    return Buffer.from(value.buffer, value.byteOffset, value.byteLength);
  }
  if (isArray(value)) {
    for (let i = 0; i < value.length; i++) {
      value[i] = convertBlobValues(value[i]);
    }
    return value;
  }
  const record = value as Record<string, unknown>;
  for (const key of Object.keys(record)) {
    const field = record[key];
    if (isUint8Array(field) && !Buffer.isBuffer(field)) {
      record[key] = Buffer.from(field.buffer, field.byteOffset, field.byteLength);
    }
  }
  return record;
}

function isKeyPragma(source: string): boolean {
  return /^\s*(?:["'`[\]]?\w+["'`[\]]?\s*\.\s*)?key\s*=/i.test(source);
}

/**
 * 基于 Bun 原生 `bun:sqlite` 的 `better-sqlite3` 兼容驱动适配器。
 *
 * 无需安装 `better-sqlite3` 原生插件即可驱动 TypeORM 的 `type: "better-sqlite3"`：
 * - 实现 TypeORM 调用的 `prepare`、`pragma`、`close` 子集；
 * - 将 `timeout` 映射为 `PRAGMA busy_timeout`；
 * - 将 `Uint8Array` BLOB 结果转换为 `Buffer`；
 * - `prepare()` 与 better-sqlite3 一致拒绝多语句 SQL；
 * - `undefined` 或普通对象参数绑定为 `NULL`；
 * - 不支持 SQLCipher：设置 `key` pragma 时直接抛错而非明文落盘；
 * - 通过 `.native` 暴露底层 `bun:sqlite` `Database` 实例（也会传给 `prepareDatabase(db)`）。
 */
export class BunSqliteDriver {
  /** 底层原生 `bun:sqlite` `Database` 实例。 */
  readonly native: Database;
  readonly #statements = new Set<Statement>();

  constructor(filename: string, options: BunSqliteDriverOptions = {}) {
    const readonly = options.readonly === true;
    const isMemory = filename === ":memory:" || filename === "";
    if (isMemory) {
      this.native = new Database(filename || ":memory:");
    } else if (readonly) {
      this.native = new Database(filename, { readonly: true });
    } else {
      this.native = new Database(filename, { create: options.fileMustExist !== true });
    }

    if (isFiniteNumber(options.timeout) && options.timeout >= 0) {
      this.native.exec(`PRAGMA busy_timeout = ${Math.trunc(options.timeout)};`);
    }
  }

  prepare(source: string): BunSqliteStatement {
    if (hasMultipleStatements(source)) {
      throw new RangeError("The supplied SQL string contains more than one statement.");
    }
    const stmt: Statement = this.native.prepare(source);
    this.#statements.add(stmt);
    const reader = stmt.columnNames.length > 0;
    return {
      reader,
      all(...params: unknown[]): unknown[] {
        const bound = params.length === 0 ? [] : params.map(normalizeBinding);
        const rows = stmt.all(...bound);
        for (let i = 0; i < rows.length; i++) {
          rows[i] = convertBlobValues(rows[i]);
        }
        return rows;
      },
      run(...params: unknown[]): BunSqliteRunResult {
        const bound = params.length === 0 ? [] : params.map(normalizeBinding);
        const result = stmt.run(...bound);
        return {
          changes: result.changes,
          lastInsertRowid: result.lastInsertRowid,
        };
      },
    };
  }

  pragma(source: string): unknown[] {
    if (isKeyPragma(source)) {
      throw new TypeOrmConfigurationError(
        "SQLCipher encryption (the `key` option) is not supported by BunSqliteDriver (bun:sqlite). Remove `key` or provide a custom driver.",
      );
    }
    const rows = this.native.query(`PRAGMA ${source}`).all();
    for (let i = 0; i < rows.length; i++) {
      rows[i] = convertBlobValues(rows[i]);
    }
    return rows;
  }

  close(): void {
    // 显式释放已缓存的 Statement，避免 Windows 上 close() 后文件句柄仍处于 EBUSY 锁定状态
    for (const stmt of this.#statements) {
      try {
        stmt.finalize();
      } catch {
        /* 已释放句柄安全忽略 */
      }
    }
    this.#statements.clear();
    this.native.close();
  }
}
