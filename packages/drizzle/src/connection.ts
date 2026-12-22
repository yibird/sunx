import type { Database } from "bun:sqlite";
import type { ModuleInput, ModuleRegistry } from "@sunxjs/core";
import { SQL } from "bun";
import { DrizzleConfigurationError } from "./errors.ts";
import type { DrizzleFactoryFn, DrizzleConnectionInput } from "./options.ts";

export function isPlainObject(value: unknown): boolean {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

export function isBunSqliteDatabase(value: unknown): value is Database {
  if (!value || typeof value !== "object") return false;
  const c = value as { exec?: unknown; prepare?: unknown; query?: unknown; close?: unknown };
  return (
    !(value instanceof SQL) &&
    typeof c.exec === "function" &&
    typeof c.prepare === "function" &&
    typeof c.query === "function" &&
    typeof c.close === "function"
  );
}

function isSqliteUrl(url: string): boolean {
  return (
    url === ":memory:" ||
    url.startsWith("sqlite:") ||
    url.startsWith("file:") ||
    /\.(sqlite|sqlite3|db)(\?|$)/i.test(url)
  );
}

export function detectAdapter(client: SQL): "postgres" | "mysql" | "sqlite" {
  const opts = (client as unknown as { options?: { adapter?: string } }).options;
  const adapter = opts?.adapter;
  if (adapter === "mysql" || adapter === "mariadb") return "mysql";
  if (adapter === "sqlite") return "sqlite";
  return "postgres";
}

function isSqliteConnectionInput(connection: DrizzleConnectionInput): boolean {
  if (typeof connection === "string") return isSqliteUrl(connection);
  if (connection instanceof URL)
    return connection.protocol === "sqlite:" || connection.protocol === "file:";
  const adapter = (connection as { adapter?: string }).adapter;
  if (adapter === "sqlite") return true;
  if (typeof connection.url === "string") return isSqliteUrl(connection.url);
  if (typeof (connection as { filename?: unknown }).filename === "string") return true;
  return false;
}

export function openBunSqlClient(connection: DrizzleConnectionInput): {
  client: SQL;
  isSqlite: boolean;
} {
  const isSqlite = isSqliteConnectionInput(connection);
  if (typeof connection === "string" || connection instanceof URL) {
    const raw = connection.toString();
    if (isSqlite) {
      return { client: new SQL({ url: raw, safeIntegers: true }), isSqlite: true };
    }
    return { client: new SQL(raw), isSqlite: false };
  }
  const opts: SQL.Options =
    isSqlite && (connection as { safeIntegers?: boolean }).safeIntegers === undefined
      ? ({ ...connection, safeIntegers: true } as SQL.SQLiteOptions)
      : connection;
  return { client: new SQL(opts), isSqlite };
}

export async function resolveDrizzleDriver(
  client: SQL | Database,
  override?: DrizzleFactoryFn,
): Promise<{ fn: DrizzleFactoryFn; dialect: string }> {
  if (override) {
    return {
      fn: override,
      dialect: isBunSqliteDatabase(client) ? "bun-sqlite" : detectAdapter(client),
    };
  }
  if (isBunSqliteDatabase(client)) {
    const mod = await import("drizzle-orm/bun-sqlite");
    return { fn: mod.drizzle as unknown as DrizzleFactoryFn, dialect: "bun-sqlite" };
  }
  const adapter = detectAdapter(client);
  if (adapter === "mysql") {
    const mod = await import("drizzle-orm/bun-sql/mysql");
    return { fn: mod.drizzle as unknown as DrizzleFactoryFn, dialect: "mysql" };
  }
  if (adapter === "sqlite") {
    const mod = await import("drizzle-orm/bun-sql/sqlite");
    return { fn: mod.drizzle as unknown as DrizzleFactoryFn, dialect: "sqlite" };
  }
  const mod = await import("drizzle-orm/bun-sql/postgres");
  return { fn: mod.drizzle as unknown as DrizzleFactoryFn, dialect: "postgres" };
}

export function collectClients(db: object, primaryClient?: SQL | Database): Array<SQL | Database> {
  const clients: Array<SQL | Database> = [];
  const seen = new Set<unknown>();
  const add = (c: unknown) => {
    if (!c || typeof c !== "object" || seen.has(c)) return;
    if (c instanceof SQL || isBunSqliteDatabase(c)) {
      seen.add(c);
      clients.push(c);
    }
  };
  add(primaryClient);
  const rec = db as {
    $client?: unknown;
    $primary?: { $client?: unknown };
    $replicas?: readonly { $client?: unknown }[];
  };
  add(rec.$client);
  add(rec.$primary?.$client);
  if (Array.isArray(rec.$replicas)) {
    for (const replica of rec.$replicas) add(replica?.$client);
  }
  return clients;
}

export async function closeClient(client: SQL | Database, timeoutSeconds: number): Promise<void> {
  if (client instanceof SQL) {
    await client.close({ timeout: timeoutSeconds });
  } else if (isBunSqliteDatabase(client)) {
    client.close();
  }
}

export async function resolveSharedSqlClient(
  registry: ModuleRegistry,
  sqlOption: true | string,
): Promise<{ raw: SQL; sqlRef: SQL }> {
  const sqlName = sqlOption === true ? "default" : sqlOption;
  const sqlPkg = await import("@sunxjs/sql");
  const token = sqlPkg.SqlModule.token(sqlName);
  const visited = new Set<ModuleInput>();
  // 按全应用模块图定位对应 SqlModule 注册的 Token
  for (const descriptor of registry.classProviders()) {
    if (visited.has(descriptor.module)) continue;
    visited.add(descriptor.module);
    // 尝试解析可见的 SqlModule Token
    try {
      const ref = registry.module(descriptor.module);
      const client = await ref.resolve(token);
      if (client) {
        return { raw: sqlPkg.unwrapSql(client) ?? client, sqlRef: client };
      }
    } catch {
      /* 非该连接所属模块，继续寻找 */
    }
  }
  throw new DrizzleConfigurationError(
    `Could not locate @sunxjs/sql connection "${sqlName}" in this application. Import SqlModule.forRoot(${sqlName === "default" ? "..." : `{ name: "${sqlName}", ... }`}).`,
  );
}
