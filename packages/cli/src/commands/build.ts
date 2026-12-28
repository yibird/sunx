import { cpSync, existsSync, mkdirSync, rmSync, statSync } from "node:fs";
import { basename, dirname, isAbsolute, join, relative, resolve } from "node:path";
import { pathToFileURL } from "node:url";
import { loadCliConfig, type SourcemapMode } from "../config.ts";
import { CliConfigError, CliError, CliUsageError } from "../errors.ts";
import { createColors, type CliIo } from "../io.ts";
import { resolveEntryPath } from "./start.ts";

export interface BuildProjectOptions {
  readonly compile?: boolean;
  readonly aot?: boolean;
  readonly trim?: boolean;
  readonly bytecode?: boolean;
  readonly minify?: boolean;
  readonly sourcemap?: SourcemapMode;
  readonly target?: string;
  readonly outdir?: string;
  readonly external?: readonly string[];
  readonly transform?: boolean;
  readonly configPath?: string;
}

export interface BuildProjectResult {
  readonly outdir: string;
  readonly outputs: readonly { readonly path: string; readonly size: number }[];
  readonly copiedAssets: readonly string[];
  readonly compiled: boolean;
  readonly aot: boolean;
}

function formatBytes(bytes: number): string {
  if (bytes < 1024) return `${bytes} B`;
  if (bytes < 1024 * 1024) return `${(bytes / 1024).toFixed(1)} kB`;
  return `${(bytes / (1024 * 1024)).toFixed(2)} MB`;
}

async function loadTransformPlugin(projectRoot: string): Promise<Bun.BunPlugin> {
  let resolved: string;
  try {
    resolved = Bun.resolveSync("@sunxjs/transform", projectRoot);
  } catch (cause) {
    throw new CliError(
      'Transform mode is enabled, but "@sunxjs/transform" could not be resolved from this project. Install it as a devDependency or pass --no-transform.',
      1,
      { cause },
    );
  }
  const mod = (await import(pathToFileURL(resolved).href)) as {
    readonly createTransformPlugin?: () => Bun.BunPlugin;
  };
  if (typeof mod.createTransformPlugin !== "function") {
    throw new CliError('Resolved "@sunxjs/transform" does not export createTransformPlugin().');
  }
  return mod.createTransformPlugin();
}

function isInsideDir(parent: string, candidate: string): boolean {
  const rel = relative(parent, candidate);
  return rel === "" || (!rel.startsWith("..") && !isAbsolute(rel));
}

function copyAssets(projectRoot: string, outdir: string, assets: readonly string[]): string[] {
  const copied: string[] = [];
  const normRoot = resolve(projectRoot);
  const normOutdir = resolve(outdir);
  for (const pattern of assets) {
    const directPath = isAbsolute(pattern) ? resolve(pattern) : resolve(normRoot, pattern);
    if (!isInsideDir(normRoot, directPath)) {
      throw new CliConfigError(`Asset path "${pattern}" escapes project root "${normRoot}".`);
    }
    if (existsSync(directPath)) {
      const stats = statSync(directPath);
      if (isInsideDir(normOutdir, directPath)) {
        continue;
      }
      if (stats.isDirectory() && isInsideDir(directPath, normOutdir)) {
        continue;
      }
      const rel = relative(normRoot, directPath);
      const dest = resolve(normOutdir, rel);
      if (!isInsideDir(normOutdir, dest)) {
        throw new CliConfigError(`Asset destination "${dest}" escapes outdir "${normOutdir}".`);
      }
      if (stats.isDirectory()) {
        mkdirSync(dest, { recursive: true });
        cpSync(directPath, dest, { recursive: true });
        copied.push(rel.replaceAll("\\", "/"));
      } else {
        mkdirSync(dirname(dest), { recursive: true });
        cpSync(directPath, dest);
        copied.push(rel.replaceAll("\\", "/"));
      }
      continue;
    }

    const glob = new Bun.Glob(pattern);
    for (const match of glob.scanSync({ cwd: normRoot, dot: false, onlyFiles: true })) {
      const norm = match.replaceAll("\\", "/");
      if (norm.startsWith("node_modules/") || norm.includes("/node_modules/")) continue;
      const absMatch = resolve(normRoot, match);
      if (!isInsideDir(normRoot, absMatch)) continue;
      if (isInsideDir(normOutdir, absMatch)) continue;
      const dest = resolve(normOutdir, match);
      if (!isInsideDir(normOutdir, dest)) continue;
      mkdirSync(dirname(dest), { recursive: true });
      cpSync(absMatch, dest);
      copied.push(norm);
    }
  }
  return copied;
}

function deriveExecutableName(projectRoot: string): string {
  return basename(projectRoot).replace(/[^a-zA-Z0-9._-]/g, "-") || "app";
}

async function readExecutableName(projectRoot: string): Promise<string> {
  const pkgPath = join(projectRoot, "package.json");
  if (existsSync(pkgPath)) {
    try {
      const pkg = (await Bun.file(pkgPath).json()) as { readonly name?: string };
      if (typeof pkg.name === "string" && pkg.name.trim().length > 0) {
        const clean = pkg.name.includes("/") ? pkg.name.slice(pkg.name.indexOf("/") + 1) : pkg.name;
        const safe = clean.replace(/[^a-zA-Z0-9._-]/g, "-");
        if (safe.length > 0) return safe;
      }
    } catch {
      // fall back to directory name
    }
  }
  return deriveExecutableName(projectRoot);
}

/** Bundles a Sunx application with `Bun.build` or compiles a standalone executable. */
export async function buildProject(
  options: BuildProjectOptions,
  io: CliIo,
): Promise<BuildProjectResult> {
  const { config, projectRoot } = await loadCliConfig(io.cwd, options.configPath);
  const entryPath = resolveEntryPath(projectRoot, config.sourceRoot, config.entryFile);

  const aot = options.aot ?? config.build?.aot ?? false;
  const trim = options.trim ?? config.build?.trim ?? false;
  if (aot && options.compile === false) {
    throw new CliUsageError("--aot cannot be combined with --no-compile.");
  }
  const compile = options.compile ?? (aot ? true : (config.build?.compile ?? false));
  const bytecode = options.bytecode ?? config.build?.bytecode ?? false;
  const minify = options.minify ?? config.build?.minify ?? false;
  const sourcemap: SourcemapMode = options.sourcemap ?? config.build?.sourcemap ?? "none";
  const target = options.target ?? config.build?.target ?? "bun";
  const external = options.external ?? config.build?.external ?? [];
  let transform = options.transform ?? config.transform;
  if (transform === undefined && compile) {
    try {
      Bun.resolveSync("@sunxjs/transform", projectRoot);
      transform = true;
    } catch {
      transform = false;
    }
  }
  const useTransform = transform ?? false;
  const assets = config.build?.assets ?? [];

  if (aot && bytecode) {
    throw new CliUsageError("--aot cannot be combined with --bytecode.");
  }
  if (trim && !compile) {
    throw new CliUsageError("--trim requires --compile or --aot.");
  }
  if (bytecode && !compile) {
    throw new CliUsageError("--bytecode requires --compile.");
  }
  if (target !== "bun" && !compile) {
    throw new CliUsageError(`--target "${target}" requires --compile.`);
  }

  const defaultOutdir = resolve(projectRoot, config.build?.outdir ?? "dist");
  const isCustomOutdir = options.outdir !== undefined;
  const outdir = isCustomOutdir ? resolve(io.cwd, options.outdir!) : defaultOutdir;

  if (!compile && !isCustomOutdir && config.build?.outdir === undefined && existsSync(outdir)) {
    rmSync(outdir, { recursive: true, force: true });
  }
  mkdirSync(outdir, { recursive: true });

  const plugins: Bun.BunPlugin[] = [];
  if (useTransform) {
    plugins.push(await loadTransformPlugin(projectRoot));
  }

  const buildConfig: Bun.BuildConfig = {
    entrypoints: [entryPath],
    target: "bun",
    format: "esm",
    sourcemap: sourcemap === "none" ? "none" : sourcemap,
    external: [...external],
    // Keep class/identifier names intact so DI diagnostics and decorators work reliably.
    minify: minify ? { whitespace: true, syntax: true, identifiers: false } : false,
    plugins,
  };

  if (compile) {
    const exeBase = await readExecutableName(projectRoot);
    const ext =
      target === "bun"
        ? process.platform === "win32"
          ? ".exe"
          : ""
        : target.includes("windows")
          ? ".exe"
          : "";
    const outfile = join(outdir, `${exeBase}${ext}`);
    const compileOptions = {
      outfile,
      ...(target !== "bun" ? { target: target as Bun.Build.CompileTarget } : {}),
      ...(aot ? { aot: true } : {}),
      ...(trim ? { trim: true } : {}),
    } as Exclude<Bun.BuildConfig["compile"], boolean | Bun.Build.CompileTarget | undefined>;
    buildConfig.compile = compileOptions;
    if (bytecode) {
      buildConfig.bytecode = true;
    }
  } else {
    buildConfig.outdir = outdir;
  }

  const result = await Bun.build(buildConfig);
  if (!result.success) {
    const details = result.logs.map((log) => log.message).join("\n");
    throw new CliError(`Build failed:\n${details || "Unknown Bun.build error."}`);
  }

  const outputs = result.outputs.map((artifact) => ({
    path: relative(projectRoot, artifact.path).replaceAll("\\", "/"),
    size:
      artifact.size > 0
        ? artifact.size
        : existsSync(artifact.path)
          ? statSync(artifact.path).size
          : 0,
  }));
  const copiedAssets = assets.length > 0 ? copyAssets(projectRoot, outdir, assets) : [];

  const colors = createColors(io.env, "stdout");
  io.stdout(
    colors.green(
      compile ? (aot ? "Compiled AOT executable:" : "Compiled executable:") : "Built bundle:",
    ),
  );
  for (const out of outputs) {
    io.stdout(`  ${out.path} ${colors.dim(`(${formatBytes(out.size)})`)}`);
  }
  for (const asset of copiedAssets) {
    io.stdout(`  ${colors.dim("asset")} ${asset}`);
  }

  return {
    outdir,
    outputs,
    copiedAssets,
    compiled: compile,
    aot,
  };
}
