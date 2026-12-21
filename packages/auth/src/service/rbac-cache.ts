import type { AuthCacheLike, AuthSchema, AuthSession } from "../contracts.ts";
import type { AuthServiceOptions } from "./types.ts";

/**
 * 角色与权限解析缓存（带进程内 singleflight 去重与容错回源）。
 * 缓存读写失败仅记录警告，绝不阻断正常鉴权流程。
 */
export class AuthRbacCache<TSchema extends AuthSchema> {
  readonly #realm: string;
  readonly #resolveRoles: AuthServiceOptions<TSchema>["resolveRoles"];
  readonly #resolvePermissions: AuthServiceOptions<TSchema>["resolvePermissions"];
  readonly #cache: AuthCacheLike | undefined;
  readonly #ttlMs: number;
  readonly #prefix: string;
  readonly #warn: (message: string, context: Record<string, unknown>) => void;
  readonly #inflightRoles = new Map<string, Promise<readonly TSchema["role"][]>>();
  readonly #inflightPermissions = new Map<string, Promise<readonly string[]>>();

  constructor(
    realm: string,
    resolveRoles: AuthServiceOptions<TSchema>["resolveRoles"],
    resolvePermissions: AuthServiceOptions<TSchema>["resolvePermissions"],
    cache: AuthCacheLike | undefined,
    ttlMs: number,
    prefix: string,
    warn: (message: string, context: Record<string, unknown>) => void,
  ) {
    this.#realm = realm;
    this.#resolveRoles = resolveRoles;
    this.#resolvePermissions = resolvePermissions;
    this.#cache = cache;
    this.#ttlMs = ttlMs;
    this.#prefix = prefix;
    this.#warn = warn;
  }

  async getRoles(session: AuthSession<TSchema>): Promise<readonly TSchema["role"][]> {
    if (!this.#resolveRoles) return Object.freeze([]);
    const cacheKey = `${this.#prefix}:${this.#realm}:roles:${session.subjectId}`;
    return this.#fetchCached(cacheKey, this.#inflightRoles, "roles", session.subjectId, () =>
      this.#resolveRoles!(session.subjectId, session),
    );
  }

  async getPermissions(session: AuthSession<TSchema>): Promise<readonly string[]> {
    if (!this.#resolvePermissions) return Object.freeze([]);
    const cacheKey = `${this.#prefix}:${this.#realm}:perms:${session.subjectId}`;
    return this.#fetchCached(
      cacheKey,
      this.#inflightPermissions,
      "permissions",
      session.subjectId,
      () => this.#resolvePermissions!(session.subjectId, session),
    );
  }

  async invalidate(subjectId: string): Promise<void> {
    if (!this.#cache) return;
    const rolesKey = `${this.#prefix}:${this.#realm}:roles:${subjectId}`;
    const permsKey = `${this.#prefix}:${this.#realm}:perms:${subjectId}`;
    await Promise.all([this.#cache.del(rolesKey), this.#cache.del(permsKey)]);
  }

  async #fetchCached<V extends string>(
    cacheKey: string,
    inflightMap: Map<string, Promise<readonly V[]>>,
    kind: "roles" | "permissions",
    subjectId: string,
    resolver: () => readonly V[] | Promise<readonly V[]>,
  ): Promise<readonly V[]> {
    const inflight = inflightMap.get(cacheKey);
    if (inflight) return inflight;

    const task = (async () => {
      if (this.#cache) {
        try {
          const cached = await this.#cache.get<readonly V[]>(cacheKey);
          if (Array.isArray(cached)) return Object.freeze([...cached]);
        } catch (cause) {
          this.#warn(`Auth permissionCache get ${kind} failed; falling back to resolver.`, {
            event: "auth.permissionCache.readFailed",
            realm: this.#realm,
            subjectId,
            reason: cause instanceof Error ? cause.message : String(cause),
          });
        }
      }
      const resolved = Object.freeze([...(await resolver())]);
      if (this.#cache) {
        try {
          await this.#cache.set(cacheKey, [...resolved], { ttl: this.#ttlMs });
        } catch (cause) {
          this.#warn(`Auth permissionCache set ${kind} failed.`, {
            event: "auth.permissionCache.writeFailed",
            realm: this.#realm,
            subjectId,
            reason: cause instanceof Error ? cause.message : String(cause),
          });
        }
      }
      return resolved;
    })();

    inflightMap.set(cacheKey, task);
    try {
      return await task;
    } finally {
      if (inflightMap.get(cacheKey) === task) {
        inflightMap.delete(cacheKey);
      }
    }
  }
}
