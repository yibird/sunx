import type { RouteInfo } from "@sunxjs/http";

export const labelOf = (route: RouteInfo): string => `${route.controller}_${route.handler}`;

interface ParsedPath {
  readonly template: string;
  readonly params: readonly string[];
}

/**
 * 统一解析路由路径，生成 OpenAPI 路径模板与去重后的路径参数名列表：
 * - 跳过孤立的 `:` 段，避免生成非法空占位符 `{}`；
 * - 预先保留所有显式 `:name` 参数名，确保通配符 `*` 不会与 `:wildcard` 撞名；
 * - 通配符或重复显式参数自动按 `_2`、`_3` 递增消解（如 `/files/:wildcard/*` -> `/files/{wildcard}/{wildcard_2}`）。
 */
const parsePath = (path: string): ParsedPath => {
  const segments = path.split("/");
  const explicitNames = new Set<string>();
  for (const segment of segments) {
    if (segment.startsWith(":") && segment.length > 1) {
      explicitNames.add(segment.slice(1));
    }
  }

  const used = new Set<string>();
  const params: string[] = [];

  const allocate = (base: string, avoidExplicit: boolean): string => {
    if (!used.has(base) && (!avoidExplicit || !explicitNames.has(base))) {
      used.add(base);
      return base;
    }
    let suffix = 2;
    while (
      used.has(`${base}_${suffix}`) ||
      (avoidExplicit && explicitNames.has(`${base}_${suffix}`))
    ) {
      suffix += 1;
    }
    const name = `${base}_${suffix}`;
    used.add(name);
    return name;
  };

  const rendered = segments.map((segment) => {
    if (segment.startsWith(":") && segment.length > 1) {
      const name = allocate(segment.slice(1), false);
      params.push(name);
      return `{${name}}`;
    }
    if (segment === "*") {
      const name = allocate("wildcard", true);
      params.push(name);
      return `{${name}}`;
    }
    return segment;
  });

  return { template: rendered.join("/"), params };
};

/** `/users/:id` → `/users/{id}`；`/*` → `/{wildcard}`；自动消解重复与通配符撞名。 */
export const pathTemplate = (path: string): string => parsePath(path).template;

/** 路径参数完全由路径模板决定，与 `pathTemplate` 保持严格一致。 */
export const pathParamNames = (path: string): readonly string[] => parsePath(path).params;

/**
 * 将 OpenAPI 路径模板归一化为层级签名（如 `/users/{id}` 与 `/users/{userId}` 均为 `/users/{}`），
 * 用于检测 OpenAPI 3.1/3.2 规范禁止的等价模板路径冲突。
 */
export const canonicalPathTemplate = (template: string): string =>
  template.replace(/\{[^}]+\}/g, "{}");
