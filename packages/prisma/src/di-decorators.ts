import {
  inject,
  InjectionContextError,
  ProviderNotExportedError,
  ProviderNotFoundError,
  type InjectionToken,
} from "@sunxjs/core";
import { PrismaClientNotFoundError, PrismaTransactionError } from "./errors.ts";
import {
  DEFAULT_PRISMA_NAME,
  getPrismaToken,
  getPrismaTransactionHostToken,
  normalizePrismaName,
} from "./tokens.ts";
import type { PrismaTransactionalOptions, PrismaTxConfig } from "./transaction/types.ts";
import type { PrismaTransactionHost } from "./transaction/host.ts";

function resolvePrismaToken<T>(token: InjectionToken<T>, connectionName: string): T {
  try {
    return inject(token);
  } catch (error) {
    if (error instanceof ProviderNotFoundError || error instanceof ProviderNotExportedError) {
      throw new PrismaClientNotFoundError(connectionName, undefined, { cause: error });
    }
    throw error;
  }
}

/**
 * TC39 Stage 3 字段装饰器：注入事务感知的 Prisma 8 客户端实例。
 * @deprecated 请优先使用构造函数注入或 `inject(getPrismaToken(name))`。
 */
export function InjectPrisma(name: string = DEFAULT_PRISMA_NAME) {
  const connectionName = normalizePrismaName(name);
  const token = getPrismaToken(connectionName);
  return (_value: undefined, context: ClassFieldDecoratorContext): (() => any) => {
    if (context.kind !== "field") {
      throw new PrismaTransactionError("@InjectPrisma can only decorate a class field.", {
        connection: connectionName,
      });
    }
    return () => resolvePrismaToken(token, connectionName);
  };
}

/**
 * TC39 Stage 3 字段装饰器：注入指定连接的 `PrismaTransactionHost`。
 * @deprecated 请优先使用构造函数注入或 `inject(getPrismaTransactionHostToken(name))`。
 */
export function InjectTransactionHost(name: string = DEFAULT_PRISMA_NAME) {
  const connectionName = normalizePrismaName(name);
  const token = getPrismaTransactionHostToken(connectionName);
  return (_value: undefined, context: ClassFieldDecoratorContext): (() => any) => {
    if (context.kind !== "field") {
      throw new PrismaTransactionError("@InjectTransactionHost can only decorate a class field.", {
        connection: connectionName,
      });
    }
    return () => resolvePrismaToken(token, connectionName);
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
 * TC39 Stage 3 方法装饰器：在 `PrismaTransactionHost.withTransaction()` 中执行异步方法。
 * 支持 `@Transactional("analytics")` 或 `@Transactional<Client>({ config: { isolationLevel: "serializable" } })`。
 */
export function Transactional<TClient extends object = any>(
  nameOrOptions?: string | PrismaTransactionalOptions<PrismaTxConfig<TClient>>,
) {
  const options: PrismaTransactionalOptions<PrismaTxConfig<TClient>> =
    typeof nameOrOptions === "string" ? { connection: nameOrOptions } : (nameOrOptions ?? {});
  const connectionName = normalizePrismaName(options.connection);
  const hostToken = getPrismaTransactionHostToken<any>(connectionName);

  return <This extends object, Args extends readonly unknown[], Return>(
    originalMethod: (this: This, ...args: Args) => Return,
    context: ClassMethodDecoratorContext<This, (this: This, ...args: Args) => Return>,
  ): ((this: This, ...args: Args) => Promise<Awaited<Return>>) => {
    if (context.kind !== "method") {
      throw new PrismaTransactionError("@Transactional can only decorate a class method.", {
        connection: connectionName,
      });
    }
    if (context.static) {
      throw new PrismaTransactionError("@Transactional cannot decorate a static method.", {
        connection: connectionName,
      });
    }

    const hostsByInstance = new WeakMap<object, PrismaTransactionHost<any>>();
    context.addInitializer(function (this: This) {
      try {
        hostsByInstance.set(this, resolvePrismaToken(hostToken, connectionName));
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
          new PrismaTransactionError(
            `@Transactional() on "${methodName}" requires a container-managed instance with Prisma client "${connectionName}".`,
            { connection: connectionName },
          ),
        );
      }
      return host.withTransaction(txOptions, () => {
        const result = originalMethod.apply(this, args as unknown as any[]);
        if (!isPromiseLike(result)) {
          return Promise.reject(
            new PrismaTransactionError(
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
