import { dirname, isAbsolute, relative, resolve, sep } from "node:path";
import { OpenApiError } from "./errors.ts";
import { isString } from "@sunxjs/core/internal";

/** 与内容寻址静态文件一致的缓存策略；资产 URL 带安装版本，升级会自然失效。 */
export const ASSET_CACHE_CONTROL = "public, max-age=31536000, immutable";

export interface AssetPackage {
  /** 包名；从消费者自己的安装中解析。 */
  readonly name: string;
  /** 包内目录；缺省为包根目录。 */
  readonly directory?: string;
  /** 允许提供的文件名 → Content-Type；也是安全允许列表。 */
  readonly files: Readonly<Record<string, string>>;
}

const notFound = (): Response => new Response("Not found", { status: 404 });

/** 缓存键区分 `directory: undefined` 与显式子目录（含空串），避免同包不同配置互相命中缓存。 */
const cacheKeyOf = (pkg: AssetPackage): string =>
  pkg.directory === undefined ? `${pkg.name}\0` : `${pkg.name}\0\x01${pkg.directory}`;

/**
 * 校验相对路径安全并验证解析结果严格停留在 `baseDir` 之内，
 * 拦截 `..` 路径穿越、绝对路径、Windows 盘符前缀与空字节注入。
 */
const resolveContainedPath = (
  baseDir: string,
  subPath: string,
  label: "directory" | "file",
  allowBaseItself: boolean,
): string => {
  if (
    subPath === "" ||
    subPath.includes("\0") ||
    isAbsolute(subPath) ||
    subPath.startsWith("/") ||
    subPath.startsWith("\\") ||
    /^[A-Za-z]:/.test(subPath) ||
    subPath.split(/[/\\]/).includes("..")
  ) {
    throw new OpenApiError(
      `Invalid asset ${label} "${subPath}": path traversal and absolute paths are not allowed.`,
    );
  }
  const base = resolve(baseDir);
  const target = resolve(base, subPath);
  const rel = relative(base, target);
  const escapes = rel === ".." || rel.startsWith(`..${sep}`) || isAbsolute(rel);
  if (escapes || (!allowBaseItself && rel === "")) {
    throw new OpenApiError(
      `Invalid asset ${label} "${subPath}": resolved path escapes the package directory.`,
    );
  }
  return target;
};

/**
 * 管理来自可选 peer 依赖包的同源静态资源：
 * - 按 `name + directory` 缓存解析结果；
 * - 通过允许列表与目录包含校验阻止路径穿越。
 */
export class PackageAssets {
  static readonly #cache = new Map<string, Promise<PackageAssets>>();

  private constructor(
    readonly version: string,
    readonly directory: string,
    readonly files: Readonly<Record<string, string>>,
  ) {}

  /** 计算资源文件的绝对磁盘路径；拒绝路径穿越与绝对路径。 */
  pathOf(name: string): string {
    return resolveContainedPath(this.directory, name, "file", false);
  }

  /** 安装版本作为查询参数，使 immutable 缓存真实有效。 */
  href(mountedAt: string, name: string): string {
    const base = mountedAt.endsWith("/") ? mountedAt.slice(0, -1) : mountedAt;
    return `${base}/${name}?v=${encodeURIComponent(this.version)}`;
  }

  /**
   * 先检查允许列表，再解析包；任意不在列表中的名字即使包未安装也直接 404。
   */
  static async serve(pkg: AssetPackage, name: string): Promise<Response> {
    const type = Object.hasOwn(pkg.files, name) ? pkg.files[name] : undefined;
    if (type === undefined) return notFound();

    const assets = await PackageAssets.resolve(pkg);
    const file = Bun.file(assets.pathOf(name));
    if (!(await file.exists())) return notFound();
    return new Response(file, {
      headers: {
        "cache-control": ASSET_CACHE_CONTROL,
        "content-type": type,
      },
    });
  }

  /** 缓存 Promise；冷启动时页面与多个资产请求不会重复解析。 */
  static resolve(pkg: AssetPackage): Promise<PackageAssets> {
    const key = cacheKeyOf(pkg);
    const cached = PackageAssets.#cache.get(key);
    if (cached !== undefined) return cached;

    const resolving = PackageAssets.#read(pkg).catch((error: unknown) => {
      PackageAssets.#cache.delete(key);
      throw error;
    });
    PackageAssets.#cache.set(key, resolving);
    return resolving;
  }

  static async #read(pkg: AssetPackage): Promise<PackageAssets> {
    let manifestPath: string;
    try {
      manifestPath = Bun.resolveSync(`${pkg.name}/package.json`, import.meta.dir);
    } catch {
      throw new OpenApiError(
        `${pkg.name} did not resolve from @sunxjs/openapi. It is an optional peer dependency: ` +
          `bun add ${pkg.name}`,
      );
    }

    const root = resolve(dirname(manifestPath));
    const directory =
      pkg.directory === undefined
        ? root
        : resolveContainedPath(root, pkg.directory, "directory", true);
    const manifest = (await Bun.file(manifestPath).json()) as { version?: unknown };
    const version = isString(manifest.version) ? manifest.version : "0";

    return new PackageAssets(version, directory, pkg.files);
  }

  /** 仅测试使用：观察包缺失/重试路径。 */
  static reset(): void {
    PackageAssets.#cache.clear();
  }
}
