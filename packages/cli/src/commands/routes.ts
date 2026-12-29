import { existsSync } from "node:fs";
import { dirname, join, resolve } from "node:path";
import { pathToFileURL } from "node:url";
import { loadCliConfig } from "../config.ts";
import { CliError } from "../errors.ts";
import type { CliIo } from "../io.ts";

export interface InspectRoutesOptions {
  readonly entry?: string;
  readonly exportName?: string;
  readonly json?: boolean;
  readonly configPath?: string;
}

export interface RouteRow {
  readonly method: string;
  readonly path: string;
  readonly tier: string;
  readonly middlewareCount: number;
  readonly timeout: number;
  readonly hasValidation: boolean;
  readonly controller: string;
  readonly handler: string;
  readonly sse: boolean;
}

export interface InspectRoutesResult {
  readonly routes: readonly RouteRow[];
  readonly gateways: readonly string[];
}

export function resolveModuleFile(
  projectRoot: string,
  sourceRoot: string,
  explicit?: string,
): string {
  const candidates = explicit
    ? [resolve(projectRoot, explicit)]
    : [
        resolve(projectRoot, sourceRoot, "app.module.ts"),
        resolve(projectRoot, "src", "app.module.ts"),
        resolve(projectRoot, "app.module.ts"),
      ];
  const hit = candidates.find((p) => existsSync(p));
  if (!hit) {
    throw new CliError(
      `App module file not found (tried: ${candidates.join(", ")}). Pass --entry <file>.`,
    );
  }
  return hit;
}

function pickRootModule(exported: Record<string, unknown>, exportName?: string): unknown {
  if (exportName !== undefined) {
    if (!(exportName in exported)) {
      throw new CliError(`Export "${exportName}" was not found in module file.`);
    }
    return exported[exportName];
  }
  if (exported.AppModule !== undefined) return exported.AppModule;
  if (exported.default !== undefined) return exported.default;
  const firstMod = Object.entries(exported).find(([k]) => k.endsWith("Module"));
  if (firstMod) return firstMod[1];
  throw new CliError('Module file must export "AppModule", "default", or specify --export <name>.');
}

const TRANSFORM_PRELOADED = Symbol.for("sunx:transform:preloaded");

function resolveInstalledPackage(pkgName: string, startDir: string): string | undefined {
  let dir = resolve(startDir);
  const pkgSegments = pkgName.split("/");
  while (true) {
    if (existsSync(join(dir, "node_modules", ...pkgSegments))) {
      try {
        return pathToFileURL(Bun.resolveSync(pkgName, startDir)).href;
      } catch {
        return undefined;
      }
    }
    const parent = dirname(dir);
    if (parent === dir) return undefined;
    dir = parent;
  }
}

/**
 * 优先从项目目录解析真实安装的依赖，随后仅回退到 CLI 自身真实安装的 `node_modules` 依赖；
 * 绝不触发裸 specifier 解析或 Bun 全局自动安装缓存，缺失时返回 `undefined`。
 */
export function resolvePackageFromProjectOrCli(
  pkgName: string,
  projectRoot: string,
  cliDir: string = import.meta.dir,
): string | undefined {
  return resolveInstalledPackage(pkgName, projectRoot) ?? resolveInstalledPackage(pkgName, cliDir);
}

/**
 * 在 CLI 动态加载用户应用模块前自动注册 `@sunxjs/transform` Bun 插件（幂等），
 * 确保即使未通过 `bun --preload @sunxjs/transform/preload` 启动，带 `@Injectable()` 装饰器的模块也能正常解析。
 */
export async function ensureTransformPlugin(projectRoot: string): Promise<void> {
  const g = globalThis as Record<PropertyKey, unknown>;
  if (g[TRANSFORM_PRELOADED] || typeof Bun === "undefined" || typeof Bun.plugin !== "function") {
    return;
  }
  const spec = resolvePackageFromProjectOrCli("@sunxjs/transform", projectRoot);
  if (!spec) return;
  try {
    const mod = (await import(spec)) as {
      createTransformPlugin?: () => Parameters<typeof Bun.plugin>[0];
    };
    if (typeof mod.createTransformPlugin === "function") {
      g[TRANSFORM_PRELOADED] = true;
      Bun.plugin(mod.createTransformPlugin());
    }
  } catch {
    // 项目未安装 @sunxjs/transform 或未使用类装饰器时静默回退
  }
}

/**
 * 临时静默应用启动与销毁阶段的 `process.stdout` / `console.{log,info,debug,warn}` 输出，
 * 避免业务侧 `LoggerModule`（如 `ConsoleTransport`）污染 `sunx routes --json` / `sunx graph --format json` 的标准输出。
 */
export async function withMutedAppStdout<T>(fn: () => Promise<T>): Promise<T> {
  const origWrite = process.stdout.write;
  const con = globalThis.console as unknown as Record<string, unknown>;
  const origLog = con.log;
  const origInfo = con.info;
  const origDebug = con.debug;
  const origWarn = con.warn;
  const noop = () => {};
  process.stdout.write = (() => true) as typeof process.stdout.write;
  con.log = noop;
  con.info = noop;
  con.debug = noop;
  con.warn = noop;
  try {
    return await fn();
  } finally {
    process.stdout.write = origWrite;
    con.log = origLog;
    con.info = origInfo;
    con.debug = origDebug;
    con.warn = origWarn;
  }
}

/** Loads an application module, bootstraps routes without binding a port, and prints dispatch tiers. */
export async function inspectProjectRoutes(
  options: InspectRoutesOptions,
  io: CliIo,
): Promise<InspectRoutesResult> {
  const { config, projectRoot } = await loadCliConfig(io.cwd, options.configPath);
  const file = resolveModuleFile(projectRoot, config.sourceRoot, options.entry);

  const { routes, gateways } = await withMutedAppStdout(async () => {
    const httpSpec = resolvePackageFromProjectOrCli("@sunxjs/http", projectRoot);
    if (!httpSpec) {
      throw new CliError(
        '"@sunxjs/http" is required for `sunx routes`, but it is not installed in this project. Run `bun add @sunxjs/http @sunxjs/core` first.',
      );
    }
    await ensureTransformPlugin(projectRoot);
    const exported = (await import(pathToFileURL(file).href)) as Record<string, unknown>;
    const rootModule = pickRootModule(exported, options.exportName);

    const httpMod = (await import(httpSpec)) as unknown as {
      HttpFactory: {
        create: (
          root: unknown,
          opts?: { logger?: false },
        ) => Promise<{
          bootstrap: () => Promise<void>;
          close: () => Promise<void>;
          server: {
            inspectRoutes: () => readonly RouteRow[];
            gatewayPaths: readonly string[];
          };
        }>;
      };
    };

    const app = await httpMod.HttpFactory.create(rootModule, { logger: false });
    try {
      await app.bootstrap();
      return {
        routes: [...app.server.inspectRoutes()],
        gateways: [...app.server.gatewayPaths],
      };
    } finally {
      await app.close();
    }
  });

  if (options.json) {
    io.stdout(JSON.stringify({ routes, gateways }, null, 2));
  } else if (routes.length === 0 && gateways.length === 0) {
    io.stdout("No HTTP routes or WebSocket gateways registered.");
  } else {
    const mW = Math.max(6, ...routes.map((r) => (r.sse ? 3 : r.method.length)));
    const pW = Math.max(4, ...routes.map((r) => r.path.length));
    const tW = Math.max(4, ...routes.map((r) => r.tier.length));
    const header = `${"METHOD".padEnd(mW)}  ${"PATH".padEnd(pW)}  ${"TIER".padEnd(tW)}  MW  TIMEOUT  HANDLER`;
    io.stdout(header);
    io.stdout("-".repeat(header.length));
    for (const r of routes) {
      const verb = r.sse ? "SSE" : r.method;
      io.stdout(
        `${verb.padEnd(mW)}  ${r.path.padEnd(pW)}  ${r.tier.padEnd(tW)}  ${String(r.middlewareCount).padStart(2)}  ${String(r.timeout).padStart(7)}  ${r.controller}.${r.handler}`,
      );
    }
    for (const gw of gateways) {
      io.stdout(`${"WS".padEnd(mW)}  ${gw.padEnd(pW)}  ${"ws".padEnd(tW)}   -        -  gateway`);
    }
  }
  return { routes, gateways };
}
