import { createToken, type TypedToken } from "@sunxjs/core";
import type { AuthSchema, AuthSession } from "./contracts.ts";
import { AuthConfigurationError } from "./errors.ts";
import type { AuthService } from "./service/service.ts";
import { isArray, isString } from "@sunxjs/core/internal";

const REALM_PATTERN = /^[A-Za-z0-9_-]+$/;

export interface DefineAuthOptions<
  TRealm extends string = "default",
  TRole extends string = string,
  TPermission extends string = string,
  TDevice extends string = string,
> {
  /** 账号体系标识（如 `"user"`、`"admin"`），用于隔离存储前缀、DI Token 与请求上下文，默认 `"default"`。 */
  readonly realm?: TRealm;
  /** 可选声明当前体系允许的角色字面量集合，用于全链路编译期类型检查。 */
  readonly roles?: readonly TRole[];
  /** 可选声明当前体系允许的权限字面量集合，用于全链路编译期类型检查。 */
  readonly permissions?: readonly TPermission[];
  /** 可选声明当前体系允许的设备/终端类型集合（如 `"web"`、`"ios"`）。 */
  readonly devices?: readonly TDevice[];
}

/**
 * 强类型账号体系定义：
 * - 携带独立的 `TypedToken<AuthService<TSchema>>`，支持同应用内多账号体系（如 `userAuth` 与 `adminAuth`）完全隔离；
 * - 支持通过 `.withData<TData>()` 与 `.withSubject<TSubjectId>()` 在不丢失字面量推导的前提下细化会话载荷与主体 ID 类型。
 */
export interface AuthDefinition<TSchema extends AuthSchema = AuthSchema> {
  readonly realm: TSchema["realm"];
  readonly token: TypedToken<AuthService<TSchema>>;
  readonly roles?: readonly TSchema["role"][];
  readonly permissions?: readonly TSchema["permission"][];
  readonly devices?: readonly TSchema["device"][];
  readonly __schema?: TSchema;
  withData<TData extends Readonly<Record<string, unknown>>>(): AuthDefinition<
    AuthSchema<
      TSchema["realm"],
      TSchema["subjectId"],
      TSchema["role"],
      TSchema["permission"],
      TSchema["device"],
      TData
    >
  >;
  withSubject<TSubjectId extends string>(): AuthDefinition<
    AuthSchema<
      TSchema["realm"],
      TSubjectId,
      TSchema["role"],
      TSchema["permission"],
      TSchema["device"],
      TSchema["data"]
    >
  >;
}

/** 提取 `AuthDefinition` 内部的 `AuthSchema`。 */
export type AuthSchemaOf<TDef> = TDef extends AuthDefinition<infer TSchema> ? TSchema : AuthSchema;

/** 提取 `AuthDefinition` 对应的强类型 `AuthSession`。 */
export type SessionOf<TDef> = AuthSession<AuthSchemaOf<TDef>>;

/** 提取 `AuthDefinition` 对应的强类型 `AuthService`。 */
export type AuthServiceOf<TDef> = AuthService<AuthSchemaOf<TDef>>;

/** 提取 `AuthDefinition` 的角色联合类型。 */
export type RoleOf<TDef> = AuthSchemaOf<TDef>["role"];

/** 提取 `AuthDefinition` 的权限联合类型。 */
export type PermissionOf<TDef> = AuthSchemaOf<TDef>["permission"];

/** 提取 `AuthDefinition` 的设备类型联合类型。 */
export type DeviceOf<TDef> = AuthSchemaOf<TDef>["device"];

/** 提取 `AuthDefinition` 的主体 ID 类型。 */
export type SubjectIdOf<TDef> = AuthSchemaOf<TDef>["subjectId"];

/** 提取 `AuthDefinition` 的自定义会话数据类型。 */
export type SessionDataOf<TDef> = AuthSchemaOf<TDef>["data"];

export function assertValidRealm(realm: unknown): string {
  if (!isString(realm) || !REALM_PATTERN.test(realm)) {
    throw new AuthConfigurationError(
      "Auth realm must be a non-empty string matching /^[A-Za-z0-9_-]+$/.",
    );
  }
  return realm;
}

function buildAuthDefinition<TSchema extends AuthSchema>(
  realm: TSchema["realm"],
  token: TypedToken<AuthService<TSchema>>,
  roles: readonly TSchema["role"][] | undefined,
  permissions: readonly TSchema["permission"][] | undefined,
  devices: readonly TSchema["device"][] | undefined,
): AuthDefinition<TSchema> {
  const def: AuthDefinition<TSchema> = {
    realm,
    token,
    ...(roles === undefined ? {} : { roles }),
    ...(permissions === undefined ? {} : { permissions }),
    ...(devices === undefined ? {} : { devices }),
    withData<TData extends Readonly<Record<string, unknown>>>() {
      return buildAuthDefinition<
        AuthSchema<
          TSchema["realm"],
          TSchema["subjectId"],
          TSchema["role"],
          TSchema["permission"],
          TSchema["device"],
          TData
        >
      >(
        realm,
        token as unknown as TypedToken<
          AuthService<
            AuthSchema<
              TSchema["realm"],
              TSchema["subjectId"],
              TSchema["role"],
              TSchema["permission"],
              TSchema["device"],
              TData
            >
          >
        >,
        roles,
        permissions,
        devices,
      );
    },
    withSubject<TSubjectId extends string>() {
      return buildAuthDefinition<
        AuthSchema<
          TSchema["realm"],
          TSubjectId,
          TSchema["role"],
          TSchema["permission"],
          TSchema["device"],
          TSchema["data"]
        >
      >(
        realm,
        token as unknown as TypedToken<
          AuthService<
            AuthSchema<
              TSchema["realm"],
              TSubjectId,
              TSchema["role"],
              TSchema["permission"],
              TSchema["device"],
              TSchema["data"]
            >
          >
        >,
        roles,
        permissions,
        devices,
      );
    },
  };
  return Object.freeze(def);
}

/**
 * 定义一套强类型账号体系（支持单体系与多账号体系隔离）。
 *
 * ```ts
 * export const userAuth = defineAuth({
 *   realm: "user",
 *   roles: ["member", "admin"] as const,
 *   permissions: ["order:read", "order:write"] as const,
 *   devices: ["web", "ios"] as const,
 * }).withData<{ readonly tenantId: string }>();
 * ```
 */
export function defineAuth<
  const TRealm extends string = "default",
  const TRole extends string = string,
  const TPermission extends string = string,
  const TDevice extends string = string,
>(
  options: DefineAuthOptions<TRealm, TRole, TPermission, TDevice> = {},
): AuthDefinition<
  AuthSchema<TRealm, string, TRole, TPermission, TDevice, Readonly<Record<string, unknown>>>
> {
  if (options === null || typeof options !== "object" || isArray(options)) {
    throw new AuthConfigurationError("defineAuth options must be an object.");
  }
  const realm = assertValidRealm(options.realm ?? "default") as TRealm;
  const roles = options.roles === undefined ? undefined : Object.freeze([...options.roles]);
  const permissions =
    options.permissions === undefined ? undefined : Object.freeze([...options.permissions]);
  const devices = options.devices === undefined ? undefined : Object.freeze([...options.devices]);

  type Schema = AuthSchema<
    TRealm,
    string,
    TRole,
    TPermission,
    TDevice,
    Readonly<Record<string, unknown>>
  >;
  const token = createToken<AuthService<Schema>>(`sunx:auth:service:${realm}`);
  return buildAuthDefinition<Schema>(realm, token, roles, permissions, devices);
}

/** 默认单体系账号定义（`realm = "default"`）。 */
export const DEFAULT_AUTH: AuthDefinition<AuthSchema<"default">> = defineAuth({
  realm: "default",
});
