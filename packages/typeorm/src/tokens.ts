import { createToken, type TypedToken } from "@sunxjs/core";
import type {
  DataSource,
  EntityManager,
  EntitySchema,
  EntityTarget,
  ObjectLiteral,
  Repository,
} from "typeorm";
import { TypeOrmConfigurationError } from "./errors.ts";
import type { TypeOrmTransactionHost } from "./transaction/host.ts";

/** 默认数据源名称。 */
export const DEFAULT_DATA_SOURCE_NAME = "default";

const dataSourceTokens = new Map<string, TypedToken<DataSource>>();
const entityManagerTokens = new Map<string, TypedToken<EntityManager>>();
const transactionHostTokens = new Map<string, TypedToken<TypeOrmTransactionHost>>();
const repositoryTokensByDataSource = new Map<string, Map<unknown, TypedToken<Repository<any>>>>();
const stringEntityNames = new WeakMap<EntitySchema<any>, string>();

export function normalizeDataSourceName(name?: string): string {
  if (name === undefined) return DEFAULT_DATA_SOURCE_NAME;
  if (typeof name !== "string" || name.trim().length === 0) {
    throw new TypeOrmConfigurationError("TypeORM dataSource name must be a non-empty string.");
  }
  return name;
}

function getEntityLabel(entity: EntityTarget<any>): string {
  if (typeof entity === "function") return entity.name || "<anonymous entity>";
  if (typeof entity === "string") return entity;
  if ("options" in entity) {
    const schemaName = entity.options?.name;
    if (typeof schemaName === "string" && schemaName.length > 0) {
      stringEntityNames.set(entity, schemaName);
      return schemaName;
    }
    return stringEntityNames.get(entity) ?? "<entity schema>";
  }
  return entity.name || "<entity target>";
}

/** 获取指定数据源的 `DataSource` 强类型注入 Token（同名返回同一引用）。 */
export function getDataSourceToken(
  name: string = DEFAULT_DATA_SOURCE_NAME,
): TypedToken<DataSource> {
  const key = normalizeDataSourceName(name);
  let token = dataSourceTokens.get(key);
  if (!token) {
    token = createToken<DataSource>(`sunx:typeorm:data-source:${key}`);
    dataSourceTokens.set(key, token);
  }
  return token;
}

/** 获取指定数据源的 `EntityManager` 强类型注入 Token（同名返回同一引用）。 */
export function getEntityManagerToken(
  name: string = DEFAULT_DATA_SOURCE_NAME,
): TypedToken<EntityManager> {
  const key = normalizeDataSourceName(name);
  let token = entityManagerTokens.get(key);
  if (!token) {
    token = createToken<EntityManager>(`sunx:typeorm:entity-manager:${key}`);
    entityManagerTokens.set(key, token);
  }
  return token;
}

/** 获取指定数据源的 `TypeOrmTransactionHost` 强类型注入 Token（同名返回同一引用）。 */
export function getTransactionHostToken(
  name: string = DEFAULT_DATA_SOURCE_NAME,
): TypedToken<TypeOrmTransactionHost> {
  const key = normalizeDataSourceName(name);
  let token = transactionHostTokens.get(key);
  if (!token) {
    token = createToken<TypeOrmTransactionHost>(`sunx:typeorm:transaction-host:${key}`);
    transactionHostTokens.set(key, token);
  }
  return token;
}

/** 提取 `EntityTarget` 对应的 `Repository` 实体类型参数。 */
export type RepositoryEntity<TTarget extends EntityTarget<any>> = TTarget extends abstract new (
  ...args: any[]
) => infer Instance
  ? Instance extends ObjectLiteral
    ? Instance
    : ObjectLiteral
  : TTarget extends EntitySchema<infer SchemaEntity>
    ? SchemaEntity extends ObjectLiteral
      ? SchemaEntity
      : ObjectLiteral
    : ObjectLiteral;

/**
 * 获取指定实体与数据源对应的 `Repository` 强类型注入 Token。
 * 同一 `(entity, dataSource)` 组合永远返回同一个 Symbol 引用，支持 `inject()`、`@Injectable()` 与 `forFeature()`。
 */
export function getRepositoryToken<TTarget extends EntityTarget<any>>(
  entity: TTarget,
  dataSource: string = DEFAULT_DATA_SOURCE_NAME,
): TypedToken<Repository<RepositoryEntity<TTarget>>> {
  if (
    entity === null ||
    entity === undefined ||
    (typeof entity !== "function" && typeof entity !== "string" && typeof entity !== "object")
  ) {
    throw new TypeOrmConfigurationError("getRepositoryToken() requires a valid EntityTarget.");
  }
  const key = normalizeDataSourceName(dataSource);
  let byEntity = repositoryTokensByDataSource.get(key);
  if (!byEntity) {
    byEntity = new Map();
    repositoryTokensByDataSource.set(key, byEntity);
  }
  const mapKey = typeof entity === "object" && "options" in entity ? entity : entity;
  let token = byEntity.get(mapKey);
  if (!token) {
    token = createToken<Repository<any>>(
      `sunx:typeorm:repository:${key}:${getEntityLabel(entity)}`,
    );
    byEntity.set(mapKey, token);
  }
  return token as TypedToken<Repository<RepositoryEntity<TTarget>>>;
}
