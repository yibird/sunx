import {
  createToken,
  defineModule,
  EVENT_BUS,
  LOGGER,
  packageLogger,
  type AsyncModuleConfig,
  type DynamicModule,
  type EventBus,
  type Logger,
  type ProviderDependency,
  type ProviderLike,
  type ResolvedDependencies,
} from "@sunxjs/core";
import { isArray, isBoolean, isFunc, isRecord, isString } from "@sunxjs/core/internal";
import type { AuthSchema } from "./contracts.ts";
import { DEFAULT_AUTH, type AuthDefinition } from "./define-auth.ts";
import { AuthConfigurationError } from "./errors.ts";
import {
  AuthService,
  createAuthService,
  validateAuthServiceOptions,
  type AuthServiceOptions,
} from "./service/index.ts";

export type AuthModuleOptions<TSchema extends AuthSchema = AuthSchema> =
  AuthServiceOptions<TSchema> & {
    /** 是否注册为受控全局模块，默认 `false`。 */
    readonly global?: boolean;
  };

export type AuthModuleAsyncOptions<
  TSchema extends AuthSchema = AuthSchema,
  D extends readonly ProviderDependency[] = readonly [],
> = AsyncModuleConfig<AuthServiceOptions<TSchema> | undefined | void, D> & {
  /** 可选提前声明绑定的强类型 `AuthDefinition`，便于模块同时导出 `auth.token`。 */
  readonly auth?: AuthDefinition<TSchema>;
  /** 是否注册为受控全局模块，默认 `false`。 */
  readonly global?: boolean;
};

export type AuthRealmModuleOptions<TSchema extends AuthSchema = AuthSchema> = Omit<
  AuthServiceOptions<TSchema>,
  "auth"
> & {
  /** 是否注册为受控全局模块，默认 `false`。 */
  readonly global?: boolean;
};

export type AuthRealmModuleAsyncOptions<
  TSchema extends AuthSchema = AuthSchema,
  D extends readonly ProviderDependency[] = readonly [],
> = AsyncModuleConfig<Omit<AuthServiceOptions<TSchema>, "auth"> | undefined | void, D> & {
  /** 是否注册为受控全局模块，默认 `false`。 */
  readonly global?: boolean;
};

const AUTH_OPTIONS = createToken<AuthModuleOptions<any>>("sunx:auth:options");
const AUTH_BASE_MODULE = defineModule({ name: "AuthModule" });

function assertBooleanOption(value: unknown, label: string): void {
  if (value !== undefined && !isBoolean(value)) {
    throw new AuthConfigurationError(`${label} must be a boolean.`);
  }
}

function assertAsyncOptions(label: string, options: unknown): void {
  if (!isRecord(options)) {
    throw new AuthConfigurationError(`${label} options must be an object.`);
  }
  if (!isFunc(options.useFactory)) {
    throw new AuthConfigurationError(`${label} requires a useFactory function.`);
  }
  if (options.inject !== undefined && !isArray(options.inject)) {
    throw new AuthConfigurationError(`${label} inject must be an array.`);
  }
  if (options.imports !== undefined && !isArray(options.imports)) {
    throw new AuthConfigurationError(`${label} imports must be an array.`);
  }
}

const rootServiceProvider = {
  provide: AuthService,
  inject: [AUTH_OPTIONS, LOGGER, EVENT_BUS] as const,
  useFactory: (
    config: AuthModuleOptions<any>,
    logger: Logger,
    eventBus: EventBus,
  ): AuthService<any> =>
    createAuthService({
      ...config,
      logger: packageLogger(config.logger ?? logger, "auth"),
      eventBus: config.eventBus ?? eventBus,
    }),
};

/**
 * `@sunxjs/core` 动态认证模块：
 * - 单账号体系使用 `AuthModule.forRoot(...)` / `AuthModule.forRootAsync(...)`，导出 `AuthService` 与 `auth.token`；
 * - 多账号体系使用 `AuthModule.forRealm(userAuth, ...)` 与 `AuthModule.forRealm(adminAuth, ...)`，
 *   按独立 `auth.token` 与 `rootToken` 完全隔离，支持同一应用内自由共存。
 */
export class AuthModule {
  /** 注册主认证模块（同步配置），同时导出 `AuthService` 与对应 `auth.token`。 */
  static forRoot<TSchema extends AuthSchema = AuthSchema>(
    options: AuthModuleOptions<TSchema> = {},
  ): DynamicModule {
    validateAuthServiceOptions(options);
    assertBooleanOption(options.global, "AuthModule.forRoot() global");
    const { global, ...serviceOptions } = options;
    const authDef = (serviceOptions.auth ?? DEFAULT_AUTH) as AuthDefinition<TSchema>;
    const providers: ProviderLike[] = [
      { provide: AUTH_OPTIONS, useValue: serviceOptions },
      rootServiceProvider,
      { provide: authDef.token, useAlias: AuthService },
    ];
    return {
      module: AUTH_BASE_MODULE,
      rootToken: AuthService,
      ...(global === true ? { global: true } : {}),
      providers,
      exports: [AuthService, authDef.token],
    };
  }

  /** 从 Core 容器异步构造主认证模块（推荐用于注入共享 Redis / Cache / Config）。 */
  static forRootAsync<
    TSchema extends AuthSchema = AuthSchema,
    const D extends readonly ProviderDependency[] = readonly [],
  >(options: AuthModuleAsyncOptions<TSchema, D>): DynamicModule {
    assertAsyncOptions("AuthModule.forRootAsync", options);
    assertBooleanOption(options.global, "AuthModule.forRootAsync() global");
    const declaredAuth = options.auth;
    const providers: ProviderLike[] = [
      {
        provide: AUTH_OPTIONS,
        inject: (options.inject ?? []) as readonly ProviderDependency[],
        useFactory: async (...dependencies: unknown[]) => {
          const resolved =
            (await options.useFactory(...(dependencies as ResolvedDependencies<D>))) ?? {};
          const merged =
            declaredAuth !== undefined && resolved.auth === undefined
              ? { ...resolved, auth: declaredAuth }
              : resolved;
          if (
            declaredAuth !== undefined &&
            merged.auth !== undefined &&
            merged.auth.realm !== declaredAuth.realm
          ) {
            throw new AuthConfigurationError(
              `AuthModule.forRootAsync realm mismatch: declared "${declaredAuth.realm}" but factory returned "${merged.auth.realm}".`,
            );
          }
          validateAuthServiceOptions(merged);
          return merged;
        },
      },
      rootServiceProvider,
    ];
    const exportsList: Array<typeof AuthService | AuthDefinition<TSchema>["token"]> = [AuthService];
    if (declaredAuth !== undefined) {
      providers.push({ provide: declaredAuth.token, useAlias: AuthService });
      exportsList.push(declaredAuth.token);
    }

    return {
      module: AUTH_BASE_MODULE,
      rootToken: AuthService,
      ...(options.global === true ? { global: true } : {}),
      imports: [...(options.imports ?? [])],
      providers,
      exports: exportsList,
    };
  }

  /** 注册隔离的多账号体系模块（同步配置），通过 `auth.token` 注入。 */
  static forRealm<TSchema extends AuthSchema>(
    auth: AuthDefinition<TSchema>,
    options: AuthRealmModuleOptions<TSchema> = {},
  ): DynamicModule {
    if (!auth || typeof auth !== "object" || !isString(auth.realm) || !auth.token) {
      throw new AuthConfigurationError(
        "AuthModule.forRealm requires an AuthDefinition created by defineAuth().",
      );
    }
    assertBooleanOption(options.global, `AuthModule.forRealm(${auth.realm}) global`);
    const { global, ...serviceOptions } = options;
    const merged: AuthServiceOptions<TSchema> = { ...serviceOptions, auth };
    validateAuthServiceOptions(merged);

    const optionsToken = createToken<AuthServiceOptions<TSchema>>(
      `sunx:auth:realm-options:${auth.realm}`,
    );
    const realmBase = defineModule({ name: `AuthModule(${auth.realm})` });

    return {
      module: realmBase,
      rootToken: auth.token,
      ...(global === true ? { global: true } : {}),
      providers: [
        { provide: optionsToken, useValue: merged },
        {
          provide: auth.token,
          inject: [optionsToken, LOGGER, EVENT_BUS] as const,
          useFactory: (
            config: AuthServiceOptions<TSchema>,
            logger: Logger,
            eventBus: EventBus,
          ): AuthService<TSchema> =>
            createAuthService({
              ...config,
              auth,
              logger: packageLogger(config.logger ?? logger, "auth"),
              eventBus: config.eventBus ?? eventBus,
            }),
        },
      ],
      exports: [auth.token],
    };
  }

  /** 注册隔离的多账号体系模块（异步工厂配置），通过 `auth.token` 注入。 */
  static forRealmAsync<
    TSchema extends AuthSchema,
    const D extends readonly ProviderDependency[] = readonly [],
  >(
    auth: AuthDefinition<TSchema>,
    options: AuthRealmModuleAsyncOptions<TSchema, D>,
  ): DynamicModule {
    if (!auth || typeof auth !== "object" || !isString(auth.realm) || !auth.token) {
      throw new AuthConfigurationError(
        "AuthModule.forRealmAsync requires an AuthDefinition created by defineAuth().",
      );
    }
    assertAsyncOptions(`AuthModule.forRealmAsync(${auth.realm})`, options);
    assertBooleanOption(options.global, `AuthModule.forRealmAsync(${auth.realm}) global`);

    const optionsToken = createToken<AuthServiceOptions<TSchema>>(
      `sunx:auth:realm-options:${auth.realm}`,
    );
    const realmBase = defineModule({ name: `AuthModule(${auth.realm})` });

    return {
      module: realmBase,
      rootToken: auth.token,
      ...(options.global === true ? { global: true } : {}),
      imports: [...(options.imports ?? [])],
      providers: [
        {
          provide: optionsToken,
          inject: (options.inject ?? []) as readonly ProviderDependency[],
          useFactory: async (...dependencies: unknown[]) => {
            const resolved =
              (await options.useFactory(...(dependencies as ResolvedDependencies<D>))) ?? {};
            const merged: AuthServiceOptions<TSchema> = { ...resolved, auth };
            validateAuthServiceOptions(merged);
            return merged;
          },
        },
        {
          provide: auth.token,
          inject: [optionsToken, LOGGER, EVENT_BUS] as const,
          useFactory: (
            config: AuthServiceOptions<TSchema>,
            logger: Logger,
            eventBus: EventBus,
          ): AuthService<TSchema> =>
            createAuthService({
              ...config,
              auth,
              logger: packageLogger(config.logger ?? logger, "auth"),
              eventBus: config.eventBus ?? eventBus,
            }),
        },
      ],
      exports: [auth.token],
    };
  }
}
