import {
  createToken,
  defineModule,
  LOGGER,
  type AsyncModuleConfig,
  type DynamicModule,
  type Logger,
  type ProviderDependency,
  type ResolvedDependencies,
} from "@sunxjs/core";
import { EmailConfigurationError } from "./errors.ts";
import {
  createMailerFromPrepared,
  Mailer,
  prepareMailerOptions,
  type MailerOptions,
  type PreparedMailerOptions,
} from "./mailer/index.ts";

/** `EmailModule.forRoot()` 配置选项。 */
export type EmailModuleOptions = MailerOptions & {
  /** 是否注册为受控全局模块，默认 `false`。 */
  readonly global?: boolean;
};

/** `EmailModule.forRootAsync()` 异步配置；`imports` 用于声明工厂依赖所在的模块。 */
export type EmailModuleAsyncOptions<D extends readonly ProviderDependency[] = readonly []> =
  AsyncModuleConfig<MailerOptions, D> & {
    /** 是否注册为受控全局模块，默认 `false`。 */
    readonly global?: boolean;
  };

const EMAIL_PREPARED_OPTIONS = createToken<PreparedMailerOptions>("sunx:email:options");
const EMAIL_BASE_MODULE = defineModule({ name: "EmailModule" });

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

const mailerProvider = {
  provide: Mailer,
  inject: [EMAIL_PREPARED_OPTIONS, LOGGER],
  useFactory: (prepared: PreparedMailerOptions, logger: Logger): Mailer =>
    createMailerFromPrepared(prepared, logger),
};

function assertOptionalGlobal(value: unknown, caller: string): boolean {
  if (value === undefined) return false;
  if (typeof value !== "boolean") {
    throw new EmailConfigurationError(`${caller} global must be a boolean.`);
  }
  return value;
}

/**
 * 将 `Mailer` 作为普通 `@sunxjs/core` Provider 注册的动态模块：
 * 自动注入 Core `LOGGER`（由 `Mailer` 通过 `packageLogger(logger, "email")` 单次包装），
 * 并复用 Core 生命周期在应用关闭或启动回滚时自动幂等释放受管传输资源。
 */
export class EmailModule {
  /** 注册同步邮件配置，调用时单次急切校验并规范化配置。 */
  static forRoot(options: EmailModuleOptions = {}): DynamicModule {
    const prepared = prepareMailerOptions(options);
    const global = assertOptionalGlobal(options.global, "EmailModule.forRoot");
    return {
      module: EMAIL_BASE_MODULE,
      rootToken: Mailer,
      global,
      providers: [{ provide: EMAIL_PREPARED_OPTIONS, useValue: prepared }, mailerProvider],
      exports: [Mailer],
    };
  }

  /**
   * 从 Core 容器异步构造邮件配置；调用时即刻校验工厂定义结构，
   * 容器解析工厂结果后单次急切校验并规范化返回的 `EmailModuleOptions`。
   */
  static forRootAsync<const D extends readonly ProviderDependency[] = readonly []>(
    options: EmailModuleAsyncOptions<D>,
  ): DynamicModule {
    if (!isRecord(options)) {
      throw new EmailConfigurationError("EmailModule.forRootAsync options must be an object.");
    }
    if (typeof options.useFactory !== "function") {
      throw new EmailConfigurationError("EmailModule.forRootAsync requires a useFactory function.");
    }
    if (options.inject !== undefined && !Array.isArray(options.inject)) {
      throw new EmailConfigurationError("EmailModule.forRootAsync inject must be an array.");
    }
    if (options.imports !== undefined && !Array.isArray(options.imports)) {
      throw new EmailConfigurationError("EmailModule.forRootAsync imports must be an array.");
    }
    const global = assertOptionalGlobal(options.global, "EmailModule.forRootAsync");

    return {
      module: EMAIL_BASE_MODULE,
      rootToken: Mailer,
      global,
      imports: [...(options.imports ?? [])],
      providers: [
        {
          provide: EMAIL_PREPARED_OPTIONS,
          inject: (options.inject ?? []) as readonly ProviderDependency[],
          useFactory: async (...dependencies: unknown[]) => {
            const resolved = await options.useFactory(...(dependencies as ResolvedDependencies<D>));
            return prepareMailerOptions(resolved);
          },
        },
        mailerProvider,
      ],
      exports: [Mailer],
    };
  }
}
