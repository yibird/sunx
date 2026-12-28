import { existsSync } from "node:fs";
import { resolve } from "node:path";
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

/** Loads an application module, bootstraps routes without binding a port, and prints dispatch tiers. */
export async function inspectProjectRoutes(
  options: InspectRoutesOptions,
  io: CliIo,
): Promise<InspectRoutesResult> {
  const { config, projectRoot } = await loadCliConfig(io.cwd, options.configPath);
  const file = resolveModuleFile(projectRoot, config.sourceRoot, options.entry);
  const exported = (await import(pathToFileURL(file).href)) as Record<string, unknown>;
  const rootModule = pickRootModule(exported, options.exportName);

  const httpSpec = (() => {
    try {
      return pathToFileURL(Bun.resolveSync("@sunxjs/http", projectRoot)).href;
    } catch {
      return "@sunxjs/http";
    }
  })();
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
    const routes = app.server.inspectRoutes();
    const gateways = app.server.gatewayPaths;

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
  } finally {
    await app.close();
  }
}
