import {
  inject,
  InjectionContextError,
  ProviderNotExportedError,
  ProviderNotFoundError,
  type InjectionToken,
  type ModuleInput,
  type ModuleRegistry,
} from "@sunxjs/core";
import type { EntityTarget } from "typeorm";
import { TypeOrmDataSourceNotFoundError, TypeOrmTransactionError } from "./errors.ts";
import {
  DEFAULT_DATA_SOURCE_NAME,
  getDataSourceToken,
  getEntityManagerToken,
  getRepositoryToken,
  getTransactionHostToken,
  normalizeDataSourceName,
} from "./tokens.ts";
import type { TransactionalOptions } from "./transaction/types.ts";
import type { TypeOrmTransactionHost } from "./transaction/host.ts";

/** 内部登记：`forRoot()` 在模块中放置的零开销类标记（`eager: false`），仅供 `TypeOrmModule.forFeature()` 定位数据源模块。 */
const dataSourceMarkers = new WeakMap<Function, { readonly name: string }>();

export function registerDataSourceMarker(ctor: Function, name: string): void {
  dataSourceMarkers.set(ctor, { name });
}

export function findDataSourceModule(
  registry: ModuleRegistry,
  name: string,
): ModuleInput | undefined {
  for (const descriptor of registry.classProviders()) {
    const marker = dataSourceMarkers.get(descriptor.ctor);
    if (marker && marker.name === name) {
      return descriptor.module;
    }
  }
  return undefined;
}

/**
 * 仅按当前模块可见性解析 TypeORM Token（不会绕过 `exports` 或 `global: false` 边界）。
 */
function resolveTypeOrmToken<T>(token: InjectionToken<T>, dataSourceName: string): T {
  try {
    return inject(token);
  } catch (error) {
    if (error instanceof ProviderNotFoundError || error instanceof ProviderNotExportedError) {
      throw new TypeOrmDataSourceNotFoundError(dataSourceName, undefined, { cause: error });
    }
    throw error;
  }
}

/**
 * TC39 Stage 3 字段装饰器：向服务或控制器注入指定实体的事务感知 `Repository`（树实体自动注入 `TreeRepository`）。
 *
 * ```ts
 * export class CatsService {
 *   @InjectRepository(Cat) private readonly cats!: Repository<Cat>;
 * }
 * ```
 * @deprecated 请优先使用构造函数注入或 `inject(getRepositoryToken(entity, dataSource))`。
 */
export function InjectRepository(
  entity: EntityTarget<any>,
  dataSource: string = DEFAULT_DATA_SOURCE_NAME,
) {
  const name = normalizeDataSourceName(dataSource);
  const token = getRepositoryToken(entity, name);
  return (_value: undefined, context: ClassFieldDecoratorContext): (() => any) => {
    if (context.kind !== "field") {
      throw new TypeOrmTransactionError("@InjectRepository can only decorate a class field.", {
        dataSource: name,
      });
    }
    return () => inject(token);
  };
}

/**
 * TC39 Stage 3 字段装饰器：注入指定名称的 `DataSource`。
 * @deprecated 请优先使用构造函数注入或 `inject(getDataSourceToken(dataSource))`。
 */
export function InjectDataSource(dataSource: string = DEFAULT_DATA_SOURCE_NAME) {
  const name = normalizeDataSourceName(dataSource);
  const token = getDataSourceToken(name);
  return (_value: undefined, context: ClassFieldDecoratorContext): (() => any) => {
    if (context.kind !== "field") {
      throw new TypeOrmTransactionError("@InjectDataSource can only decorate a class field.", {
        dataSource: name,
      });
    }
    return () => resolveTypeOrmToken(token, name);
  };
}

/**
 * TC39 Stage 3 字段装饰器：注入指定数据源的基础 `EntityManager`（即 `dataSource.manager`）。
 * 注意：该 manager 不自动跟随事务上下文；在事务内请使用 `host.tx`。
 * @deprecated 请优先使用构造函数注入或 `inject(getEntityManagerToken(dataSource))`。
 */
export function InjectEntityManager(dataSource: string = DEFAULT_DATA_SOURCE_NAME) {
  const name = normalizeDataSourceName(dataSource);
  const token = getEntityManagerToken(name);
  return (_value: undefined, context: ClassFieldDecoratorContext): (() => any) => {
    if (context.kind !== "field") {
      throw new TypeOrmTransactionError("@InjectEntityManager can only decorate a class field.", {
        dataSource: name,
      });
    }
    return () => resolveTypeOrmToken(token, name);
  };
}

/**
 * TC39 Stage 3 字段装饰器：注入指定数据源的 `TypeOrmTransactionHost`。
 * @deprecated 请优先使用构造函数注入或 `inject(getTransactionHostToken(dataSource))`。
 */
export function InjectTransactionHost(dataSource: string = DEFAULT_DATA_SOURCE_NAME) {
  const name = normalizeDataSourceName(dataSource);
  const token = getTransactionHostToken(name);
  return (_value: undefined, context: ClassFieldDecoratorContext): (() => any) => {
    if (context.kind !== "field") {
      throw new TypeOrmTransactionError("@InjectTransactionHost can only decorate a class field.", {
        dataSource: name,
      });
    }
    return () => resolveTypeOrmToken(token, name);
  };
}

function isPromiseLike(value: unknown): value is PromiseLike<unknown> {
  return (
    value !== null &&
    (typeof value === "object" || typeof value === "function") &&
    typeof (value as { then?: unknown }).then === "function"
  );
}

/**
 * TC39 Stage 3 方法装饰器：在 `TypeOrmTransactionHost.withTransaction()` 中执行方法。
 *
 * - 方法必须返回 Promise；
 * - 所属类须由 `@sunxjs/core` 容器构建；
 * - 支持传入数据源名称（`@Transactional("cache")`）或完整选项（`{ propagation, isolationLevel, cancellable, dataSource }`）。
 */
export function Transactional(nameOrOptions?: string | TransactionalOptions) {
  const options: TransactionalOptions =
    typeof nameOrOptions === "string" ? { dataSource: nameOrOptions } : (nameOrOptions ?? {});
  const dataSourceName = normalizeDataSourceName(options.dataSource);
  const hostToken = getTransactionHostToken(dataSourceName);

  return <This extends object, Args extends readonly unknown[], Return>(
    originalMethod: (this: This, ...args: Args) => Return,
    context: ClassMethodDecoratorContext<This, (this: This, ...args: Args) => Return>,
  ): ((this: This, ...args: Args) => Promise<Awaited<Return>>) => {
    if (context.kind !== "method") {
      throw new TypeOrmTransactionError("@Transactional can only decorate a class method.", {
        dataSource: dataSourceName,
      });
    }
    if (context.static) {
      throw new TypeOrmTransactionError("@Transactional cannot decorate a static method.", {
        dataSource: dataSourceName,
      });
    }

    const hostsByInstance = new WeakMap<object, TypeOrmTransactionHost>();
    context.addInitializer(function (this: This) {
      try {
        const host = resolveTypeOrmToken(hostToken, dataSourceName);
        hostsByInstance.set(this, host);
      } catch (error) {
        // 若用户在单元测试里直接 `new Service()`（非容器构造），延迟到调用时给出明确错误
        if (!(error instanceof InjectionContextError)) {
          throw error;
        }
      }
    });

    const methodName = String(context.name);
    const txOptions = {
      propagation: options.propagation,
      isolationLevel: options.isolationLevel,
      cancellable: options.cancellable,
      signal: options.signal,
    };

    return function (this: This, ...args: Args): Promise<Awaited<Return>> {
      const host = hostsByInstance.get(this);
      if (!host) {
        return Promise.reject(
          new TypeOrmTransactionError(
            `@Transactional() on "${methodName}" requires a container-managed instance with DataSource "${dataSourceName}".`,
            { dataSource: dataSourceName },
          ),
        );
      }
      return host.withTransaction(txOptions, () => {
        const result = originalMethod.apply(this, args as unknown as any[]);
        if (!isPromiseLike(result)) {
          return Promise.reject(
            new TypeOrmTransactionError(
              `@Transactional() method "${methodName}" must return a Promise.`,
              { dataSource: dataSourceName },
            ),
          );
        }
        return Promise.resolve(result) as Promise<Awaited<Return>>;
      });
    };
  };
}
