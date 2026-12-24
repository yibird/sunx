import type { AuthSession } from "./contracts.ts";
import { AuthConfigurationError } from "./errors.ts";
import { isArray, isFunc, isString } from "@sunxjs/core/internal";

/** 多角色/多权限校验逻辑：`"all"` 表示全部满足（AND），`"any"` 表示满足任意一个（OR）。 */
export type AuthCheckMode = "all" | "any";

function matchSegmentWildcard(pattern: string, value: string): boolean {
  if (!pattern.includes("*")) return pattern === value;
  let pi = 0;
  let vi = 0;
  let starIdx = -1;
  let matchIdx = 0;

  while (vi < value.length) {
    if (pi < pattern.length && pattern[pi] === value[vi]) {
      pi++;
      vi++;
    } else if (pi < pattern.length && pattern[pi] === "*") {
      starIdx = pi;
      matchIdx = vi;
      pi++;
    } else if (starIdx !== -1) {
      pi = starIdx + 1;
      matchIdx++;
      vi = matchIdx;
    } else {
      return false;
    }
  }
  while (pi < pattern.length && pattern[pi] === "*") {
    pi++;
  }
  return pi === pattern.length;
}

/**
 * 冒号分段通配符权限匹配（仅解析 `granted` 中的通配符，不反向展开 `required`，防止权限提升）：
 * - `"*"` 匹配任意非空权限；
 * - 末尾分段 `"*"`（如 `"order:*"`）匹配其下 1 个或多个子分段（`"order:read"`、`"order:item:read"`）；
 * - 非末尾分段 `"*"`（如 `"*:read"`、`"dept:*:view"`）仅匹配恰好 1 个非空分段；
 * - `"**"` 匹配 1 个或多个任意非空分段；
 * - 分段内 `"*"`（如 `"order:read*"`）仅在该分段内做字符通配。
 */
export function matchPermission(granted: string, required: string): boolean {
  if (!isString(granted) || !isString(required)) return false;
  if (granted.length === 0 || required.length === 0) return false;
  if (granted === "*" || granted === required) return true;

  const gSegs = granted.split(":");
  const rSegs = required.split(":");
  if (rSegs.some((seg) => seg.length === 0)) return false;

  const gLen = gSegs.length;
  const rLen = rSegs.length;
  const visited = gSegs.includes("**") ? new Uint8Array((gLen + 1) * (rLen + 1)) : undefined;

  const matchFrom = (gi: number, ri: number): boolean => {
    if (gi === gLen && ri === rLen) return true;
    if (gi === gLen || ri === rLen) return false;

    const memoIdx = visited !== undefined ? gi * (rLen + 1) + ri : -1;
    if (visited !== undefined && visited[memoIdx] === 1) return false;

    const g = gSegs[gi]!;
    const r = rSegs[ri]!;
    let ok = false;

    if (g === "**") {
      for (let nextR = ri + 1; nextR <= rLen; nextR++) {
        if (matchFrom(gi + 1, nextR)) {
          ok = true;
          break;
        }
      }
    } else if (g === "*") {
      ok = gi === gLen - 1 ? true : matchFrom(gi + 1, ri + 1);
    } else if (matchSegmentWildcard(g, r)) {
      ok = matchFrom(gi + 1, ri + 1);
    }

    if (!ok && visited !== undefined) visited[memoIdx] = 1;
    return ok;
  };

  return matchFrom(0, 0);
}

function toReadonlyList<T extends string>(input: T | readonly T[]): readonly T[] {
  return isArray(input) ? (input as readonly T[]) : [input as T];
}

export interface RoleEvaluationResult {
  readonly allowed: boolean;
  readonly missing: readonly string[];
}

/** 评估主体持有的角色集合是否满足目标角色要求（支持 `"all"` / `"any"`）。 */
export function evaluateRoles(
  grantedRoles: readonly string[],
  required: string | readonly string[],
  mode: AuthCheckMode = "all",
): RoleEvaluationResult {
  const targets = toReadonlyList(required);
  if (targets.length === 0) {
    return Object.freeze({ allowed: true, missing: Object.freeze([]) });
  }
  const grantedSet = new Set(grantedRoles);
  if (mode === "any") {
    const matched = targets.some((role) => grantedSet.has(role));
    return Object.freeze({
      allowed: matched,
      missing: matched ? Object.freeze([]) : Object.freeze([...targets]),
    });
  }
  const missing = targets.filter((role) => !grantedSet.has(role));
  return Object.freeze({
    allowed: missing.length === 0,
    missing: Object.freeze(missing),
  });
}

export interface PermissionEvaluationOptions {
  readonly mode?: AuthCheckMode;
  readonly grantedRoles?: readonly string[];
  /** 跨角色兜底放行：当权限校验未通过时，持有任一 `orRole` 角色即视为放行。 */
  readonly orRole?: string | readonly string[];
}

export interface PermissionEvaluationResult {
  readonly allowed: boolean;
  readonly missing: readonly string[];
}

/** 评估主体持有的权限集合是否满足目标权限要求（支持通配符、`"all"` / `"any"` 与 `orRole` 角色兜底）。 */
export function evaluatePermissions(
  grantedPermissions: readonly string[],
  required: string | readonly string[],
  options: PermissionEvaluationOptions = {},
): PermissionEvaluationResult {
  const targets = toReadonlyList(required);
  if (targets.length === 0) {
    return Object.freeze({ allowed: true, missing: Object.freeze([]) });
  }

  const mode = options.mode ?? "all";
  const hasOne = (req: string): boolean =>
    grantedPermissions.some((granted) => matchPermission(granted, req));

  let allowed: boolean;
  let missing: string[];
  if (mode === "any") {
    allowed = targets.some(hasOne);
    missing = allowed ? [] : [...targets];
  } else {
    missing = targets.filter((req) => !hasOne(req));
    allowed = missing.length === 0;
  }

  if (!allowed && options.orRole !== undefined && options.grantedRoles !== undefined) {
    const fallback = evaluateRoles(options.grantedRoles, options.orRole, "any");
    if (fallback.allowed) {
      return Object.freeze({ allowed: true, missing: Object.freeze([]) });
    }
  }

  return Object.freeze({
    allowed,
    missing: Object.freeze(missing),
  });
}

/** 资源级访问控制策略契约（ABAC / 所有权校验 / 复杂业务判定）。 */
export interface AuthPolicy<TSession extends AuthSession<any> = AuthSession, TResource = void> {
  readonly name: string;
  evaluate(session: TSession, resource: TResource): boolean | Promise<boolean>;
}

/** 定义具名、可复用的强类型资源级访问策略。 */
export function definePolicy<TSession extends AuthSession<any> = AuthSession, TResource = void>(
  name: string,
  evaluate: (session: TSession, resource: TResource) => boolean | Promise<boolean>,
): AuthPolicy<TSession, TResource> {
  if (!isString(name) || name.trim().length === 0) {
    throw new AuthConfigurationError("Policy name must be a non-empty string.");
  }
  if (!isFunc(evaluate)) {
    throw new AuthConfigurationError("Policy evaluate must be a function.");
  }
  return Object.freeze({
    name: name.trim(),
    evaluate,
  });
}
