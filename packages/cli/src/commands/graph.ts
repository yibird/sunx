import { pathToFileURL } from "node:url";
import { loadCliConfig } from "../config.ts";
import { CliError } from "../errors.ts";
import type { CliIo } from "../io.ts";
import {
  ensureTransformPlugin,
  resolveModuleFile,
  resolvePackageFromProjectOrCli,
  withMutedAppStdout,
} from "./routes.ts";

export type GraphFormat = "ascii" | "mermaid" | "dot" | "json";

export interface InspectGraphOptions {
  readonly entry?: string;
  readonly exportName?: string;
  readonly format?: GraphFormat;
  readonly configPath?: string;
}

interface ModuleNode {
  readonly name: string;
  readonly imports: readonly string[];
  readonly global?: boolean;
}
interface ProviderNode {
  readonly token: string;
  readonly module: string;
  readonly scope: string;
  readonly kind: string;
}
interface DependencyEdge {
  readonly from: string;
  readonly to: string;
}
export interface GraphSnapshot {
  readonly modules: readonly ModuleNode[];
  readonly providers: readonly ProviderNode[];
  readonly edges: readonly DependencyEdge[];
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

function formatAscii(snap: GraphSnapshot): string {
  const lines: string[] = [`Modules (${snap.modules.length}):`];
  for (const mod of snap.modules) {
    const tag = mod.global ? " [global]" : "";
    const imports = mod.imports.length > 0 ? ` <- [${mod.imports.join(", ")}]` : "";
    lines.push(`  • ${mod.name}${tag}${imports}`);
    const providers = snap.providers.filter((p) => p.module === mod.name);
    for (const p of providers) {
      lines.push(`      - ${p.token} (${p.kind}, ${p.scope})`);
    }
  }
  if (snap.edges.length > 0) {
    lines.push("", `Edges (${snap.edges.length}):`);
    for (const e of snap.edges) lines.push(`  ${e.from} -> ${e.to}`);
  }
  return lines.join("\n");
}

function formatMermaid(snap: GraphSnapshot): string {
  const lines: string[] = ["graph TD"];
  const id = (name: string) => `n_${name.replaceAll(/[^A-Za-z0-9_]/g, "_")}`;
  for (const mod of snap.modules) {
    for (const imp of mod.imports) {
      lines.push(`  ${id(mod.name)}["${mod.name}"] --> ${id(imp)}["${imp}"]`);
    }
    if (mod.imports.length === 0) {
      lines.push(`  ${id(mod.name)}["${mod.name}"]`);
    }
  }
  return lines.join("\n");
}

function formatDot(snap: GraphSnapshot): string {
  const lines: string[] = ["digraph SunxGraph {"];
  for (const mod of snap.modules) {
    lines.push(`  ${JSON.stringify(mod.name)};`);
    for (const imp of mod.imports) {
      lines.push(`  ${JSON.stringify(mod.name)} -> ${JSON.stringify(imp)};`);
    }
  }
  lines.push("}");
  return lines.join("\n");
}

/** Loads an application module, initializes the DI container, and renders the dependency graph. */
export async function inspectProjectGraph(
  options: InspectGraphOptions,
  io: CliIo,
): Promise<GraphSnapshot> {
  const { config, projectRoot } = await loadCliConfig(io.cwd, options.configPath);
  const file = resolveModuleFile(projectRoot, config.sourceRoot, options.entry);

  const snap = await withMutedAppStdout(async () => {
    const coreSpec = resolvePackageFromProjectOrCli("@sunxjs/core", projectRoot);
    if (!coreSpec) {
      throw new CliError(
        '"@sunxjs/core" is required for `sunx graph`, but it is not installed in this project. Run `bun add @sunxjs/core` first.',
      );
    }
    await ensureTransformPlugin(projectRoot);
    const exported = (await import(pathToFileURL(file).href)) as Record<string, unknown>;
    const rootModule = pickRootModule(exported, options.exportName);

    const coreMod = (await import(coreSpec)) as unknown as {
      createApp: (
        root: unknown,
        opts?: { logger?: false },
      ) => {
        init: () => Promise<void>;
        close: () => Promise<void>;
        graph: () => GraphSnapshot;
      };
    };

    const app = coreMod.createApp(rootModule, { logger: false });
    try {
      await app.init();
      return app.graph();
    } finally {
      await app.close();
    }
  });

  const fmt = options.format ?? "ascii";
  if (fmt === "json") io.stdout(JSON.stringify(snap, null, 2));
  else if (fmt === "mermaid") io.stdout(formatMermaid(snap));
  else if (fmt === "dot") io.stdout(formatDot(snap));
  else io.stdout(formatAscii(snap));
  return snap;
}
