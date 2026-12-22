import type { DataSource } from "typeorm";

export interface TypeOrmHealthCheckOptions {
  /** 自定义探测 SQL；省略时自动按驱动类型选取 `SELECT 1` / `SELECT 1 FROM DUAL` / `SELECT 1 FROM DUMMY`。 */
  readonly query?: string;
}

/** 按数据库驱动返回标准轻量探测 SQL。 */
export function defaultPingQueryFor(dataSource: DataSource): string {
  const type = dataSource.options.type;
  if (type === "oracle") return "SELECT 1 FROM DUAL";
  if (type === "sap") return "SELECT 1 FROM DUMMY";
  return "SELECT 1";
}

/**
 * 创建与 `@sunxjs/http-health` `health({ checks: { database: typeormCheck(ds) } })` 兼容的健康检查函数。
 *
 * 注意：TypeORM 本身不支持底层查询取消，因此若外层健康检查超时，未完成的查询会被放弃并直接报告不健康。
 */
export function typeormCheck(
  dataSource: DataSource,
  options: TypeOrmHealthCheckOptions = {},
): () => Promise<void> {
  const query = options.query ?? defaultPingQueryFor(dataSource);
  return async (): Promise<void> => {
    if (!dataSource.isInitialized) {
      throw new Error(`TypeORM DataSource "${dataSource.options.type}" is not initialized.`);
    }
    await dataSource.query(query);
  };
}
