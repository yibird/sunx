import {
  inject,
  InjectionContextError,
  MODULES,
  ProviderNotFoundError,
  type InjectionToken,
  type ModuleInput,
  type ModuleRegistry,
} from "@sunxjs/core";
import { DrizzleDatabaseNotFoundError, DrizzleTransactionError } from "./errors.ts";
import {
  DEFAULT_DRIZZLE_NAME,
  getDrizzleToken,
  getDrizzleTransactionHostToken,
  normalizeDrizzleName,
} from "./tokens.ts";
import type {
  DrizzleTransactionalOptions,
  DrizzleTransactionHost,
  DrizzleTxConfig,
} from "./transaction.ts";

const drizzleMarkers = new WeakMap<Function, { readonly name: string }>();

export function registerDrizzleMarker(ctor: Function, name: string): void {
  drizzleMarkers.set(ctor, { name });
}

export function findDrizzleModule(registry: ModuleRegistry, name: string): ModuleInput | undefined {
  for (const descriptor of registry.classProviders()) {
    const marker = drizzleMarkers.get(descriptor.ctor);
    if (marker && marker.name === name) return descriptor.module;
  }
  return undefined;
}

function resolveDrizzleToken<T>(token: InjectionToken<T>, connectionName: string): T {
  try {
    return inject(token);
  } catch (error) {
    if (!(error instanceof ProviderNotFoundError)) throw error;
    const registry = inject(MODULES);
    const mod = findDrizzleModule(registry, connectionName);
    if (!mod) {
      throw new DrizzleDatabaseNotFoundError(connectionName, undefined, { cause: error });
    }
    return registry.module(mod).get(token);
  }
}

/** TC39 Stage 3 字段装饰器：注入事务感知的 Drizzle 数据库实例。 */
export function InjectDrizzle(name: string = DEFAULT_DRIZZLE_NAME) {
  const connectionName = normalizeDrizzleName(name);
  const token = getDrizzleToken(connectionName);
  return (_value: undefined, context: ClassFieldDecoratorContext): (() => any) => {
    if (context.kind !== "field") {
      throw new DrizzleTransactionError("@InjectDrizzle can only decorate a class field.", {
        connection: connectionName,
      });
    }
    return () => resolveDrizzleToken(token, connectionName);
  };
}

/** TC39 Stage 3 字段装饰器：注入指定数据库的 `DrizzleTransactionHost`。 */
export function InjectTransactionHost(name: string = DEFAULT_DRIZZLE_NAME) {
  const connectionName = normalizeDrizzleName(name);
  const token = getDrizzleTransactionHostToken(connectionName);
  return (_value: undefined, context: ClassFieldDecoratorContext): (() => any) => {
    if (context.kind !== "field") {
      throw new DrizzleTransactionError("@InjectTransactionHost can only decorate a class field.", {
        connection: connectionName,
      });
    }
    return () => resolveDrizzleToken(token, connectionName);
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
 * TC39 Stage 3 方法装饰器：在 `DrizzleTransactionHost.withTransaction()` 中运行异步方法。
 * 支持 `@Transactional("analytics")` 或 `@Transactional<Db>({ config: { isolationLevel: "serializable" } })`。
 */
export function Transactional<TDb = any>(
  nameOrOptions?: string | DrizzleTransactionalOptions<DrizzleTxConfig<TDb>>,
) {
  const options: DrizzleTransactionalOptions<DrizzleTxConfig<TDb>> =
    typeof nameOrOptions === "string" ? { connection: nameOrOptions } : (nameOrOptions ?? {});
  const connectionName = normalizeDrizzleName(options.connection);
  const hostToken = getDrizzleTransactionHostToken<any>(connectionName);

  return <This extends object, Args extends readonly unknown[], Return>(
    originalMethod: (this: This, ...args: Args) => Return,
    context: ClassMethodDecoratorContext<This, (this: This, ...args: Args) => Return>,
  ): ((this: This, ...args: Args) => Promise<Awaited<Return>>) => {
    if (context.kind !== "method") {
      throw new DrizzleTransactionError("@Transactional can only decorate a class method.", {
        connection: connectionName,
      });
    }
    if (context.static) {
      throw new DrizzleTransactionError("@Transactional cannot decorate a static method.", {
        connection: connectionName,
      });
    }

    const hostsByInstance = new WeakMap<object, DrizzleTransactionHost<any>>();
    context.addInitializer(function (this: This) {
      try {
        hostsByInstance.set(this, resolveDrizzleToken(hostToken, connectionName));
      } catch (error) {
        if (!(error instanceof InjectionContextError)) throw error;
      }
    });

    const methodName = String(context.name);
    const txOptions = {
      propagation: options.propagation,
      config: options.config,
      cancellable: options.cancellable,
      signal: options.signal,
    };

    return function (this: This, ...args: Args): Promise<Awaited<Return>> {
      const host = hostsByInstance.get(this);
      if (!host) {
        return Promise.reject(
          new DrizzleTransactionError(
            `@Transactional() on "${methodName}" requires a container-managed instance with Drizzle database "${connectionName}".`,
            { connection: connectionName },
          ),
        );
      }
      return host.withTransaction(txOptions, () => {
        const result = originalMethod.apply(this, args as unknown as any[]);
        if (!isPromiseLike(result)) {
          return Promise.reject(
            new DrizzleTransactionError(
              `@Transactional() method "${methodName}" must return a Promise.`,
              { connection: connectionName },
            ),
          );
        }
        return Promise.resolve(result) as Promise<Awaited<Return>>;
      });
    };
  };
}
