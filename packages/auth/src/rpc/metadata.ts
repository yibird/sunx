import type { RpcCallContext } from "@sunxjs/rpc";
import type { AuthSchema, AuthSession } from "../contracts.ts";
import type { AuthCheckMode, AuthPolicy } from "../rbac.ts";
import { isArray } from "@sunxjs/core/internal";

/** RPC 过程 `meta` 中存放认证/鉴权规则的保留字段名。 */
export const RPC_AUTH_META_FIELD = "auth" as const;

export interface RpcProcedureAuthMeta<TSchema extends AuthSchema = AuthSchema> {
  /** 显式标记为公开过程（可豁免 `defaultProtected: true`）。 */
  readonly public?: boolean;
  /** 归属账号体系 realm（多账号体系共存时避免互相拦截）。 */
  readonly realm?: TSchema["realm"];
  /** 要求必须登录认证（声明 roles / permissions / policy 时自动为 `true`）。 */
  readonly required?: boolean;
  readonly roles?: TSchema["role"] | readonly TSchema["role"][];
  readonly roleMode?: AuthCheckMode;
  readonly permissions?: TSchema["permission"] | readonly TSchema["permission"][];
  readonly permissionMode?: AuthCheckMode;
  readonly orRole?: TSchema["role"] | readonly TSchema["role"][];
  readonly policy?:
    | AuthPolicy<AuthSession<TSchema>, RpcCallContext>
    | ((session: AuthSession<TSchema>, ctx: RpcCallContext) => boolean | Promise<boolean>);
}

/** 构造用于 `defineProcedure.meta(...)` 的认证元数据片段。 */
export function rpcAuthMeta<TSchema extends AuthSchema = AuthSchema>(
  meta: RpcProcedureAuthMeta<TSchema>,
): { readonly [RPC_AUTH_META_FIELD]: RpcProcedureAuthMeta<TSchema> } {
  return Object.freeze({
    [RPC_AUTH_META_FIELD]: Object.freeze({ ...meta }),
  });
}

export function readProcedureAuthMeta(ctx: RpcCallContext): RpcProcedureAuthMeta<any> | undefined {
  const raw = ctx.meta?.[RPC_AUTH_META_FIELD];
  if (typeof raw !== "object" || raw === null || isArray(raw)) return undefined;
  return raw as RpcProcedureAuthMeta<any>;
}
