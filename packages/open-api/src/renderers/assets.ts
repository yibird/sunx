import { PackageAssets, type AssetPackage } from "../assets.ts";
import type { RendererAssets } from "../renderer.ts";
import { isArray, isFunc } from "@sunxjs/core/internal";

export interface CdnAssets {
  readonly scripts: readonly string[];
  readonly styles: readonly string[];
  readonly favicon?: string;
}

export interface PackageFiles {
  readonly scripts: readonly string[];
  readonly styles?: readonly string[];
  readonly favicon?: string;
}

export interface ResolvedRendererAssets {
  readonly scripts: readonly string[];
  readonly styles: readonly string[];
  readonly favicon?: string;
}

/**
 * 将三种资源模式统一成页面需要的 href 列表：
 * - package：解析消费者安装的 peer，并附加版本查询；
 * - cdn：使用包内置的固定版本地址；
 * - 自定义：直接使用调用者提供的地址。
 */
export const resolveRendererAssets = async (
  assets: RendererAssets,
  pkg: AssetPackage,
  cdn: CdnAssets,
  mountedAt: string,
  files: PackageFiles,
): Promise<ResolvedRendererAssets> => {
  if (assets === "cdn") {
    return {
      scripts: cdn.scripts,
      styles: cdn.styles,
      ...(cdn.favicon === undefined ? {} : { favicon: cdn.favicon }),
    };
  }
  if (typeof assets === "object") {
    return {
      scripts: assets.scripts,
      styles: assets.styles ?? [],
      ...(assets.favicon === undefined ? {} : { favicon: assets.favicon }),
    };
  }

  const resolved = await PackageAssets.resolve(pkg);
  return {
    scripts: files.scripts.map((name) => resolved.href(mountedAt, name)),
    styles: (files.styles ?? []).map((name) => resolved.href(mountedAt, name)),
    ...(files.favicon === undefined ? {} : { favicon: resolved.href(mountedAt, files.favicon) }),
  };
};

const notFound = (): Response => new Response("Not found", { status: 404 });

/** package 模式从允许列表读取；CDN/自定义模式下浏览器不会请求本路由。 */
export const serveRendererAsset = (
  assets: RendererAssets,
  pkg: AssetPackage,
  name: string,
): Promise<Response> => {
  if (assets === "package") return PackageAssets.serve(pkg, name);
  return Promise.resolve(notFound());
};

/**
 * 递归校验渲染器配置项可安全序列化为 JSON，拒绝顶层或任意深层嵌套的函数与循环引用。
 */
export const assertJsonSerializableOption = (
  value: unknown,
  path: string,
  rendererName: string,
  active = new WeakSet<object>(),
): void => {
  if (isFunc(value)) {
    throw new TypeError(
      `${rendererName} option "${path}" must be JSON-serializable; functions are not supported.`,
    );
  }
  if (value === null || typeof value !== "object") return;
  if (active.has(value)) {
    throw new TypeError(
      `${rendererName} option "${path}" must be JSON-serializable; circular references are not supported.`,
    );
  }
  active.add(value);
  if (isArray(value)) {
    for (let index = 0; index < value.length; index += 1) {
      assertJsonSerializableOption(value[index], `${path}[${index}]`, rendererName, active);
    }
  } else {
    for (const [key, entry] of Object.entries(value)) {
      assertJsonSerializableOption(entry, `${path}.${key}`, rendererName, active);
    }
  }
  active.delete(value);
};
