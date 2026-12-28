import { existsSync, statSync } from "node:fs";
import { dirname, isAbsolute, join, resolve } from "node:path";
import { pathToFileURL } from "node:url";
import { CliConfigError } from "./errors.ts";

export type SourcemapMode = "none" | "linked" | "external" | "inline";

export interface SunxGenerateConfig {
  readonly flat?: boolean;
  readonly spec?: boolean;
}

export interface SunxStartConfig {
  readonly port?: number;
  readonly hot?: boolean;
  readonly envFile?: readonly string[];
}

export interface SunxBuildConfig {
  readonly outdir?: string;
  readonly minify?: boolean;
  readonly sourcemap?: SourcemapMode;
  readonly external?: readonly string[];
  readonly assets?: readonly string[];
  readonly target?: string;
  readonly compile?: boolean;
  readonly aot?: boolean;
  readonly trim?: boolean;
  readonly bytecode?: boolean;
}

export interface SunxCliConfig {
  readonly sourceRoot?: string;
  readonly entryFile?: string;
  readonly globalPrefix?: string;
  readonly transform?: boolean;
  readonly generate?: SunxGenerateConfig;
  readonly start?: SunxStartConfig;
  readonly build?: SunxBuildConfig;
}

export interface ResolvedCliConfig {
  readonly config: SunxCliConfig & {
    readonly sourceRoot: string;
    readonly entryFile: string;
  };
  readonly configPath: string | undefined;
  readonly projectRoot: string;
}

const CONFIG_FILENAMES = ["sunx.config.ts", "sunx.config.js", "sunx.json"] as const;
const VALID_SOURCEMAPS = new Set<string>(["none", "linked", "external", "inline"]);

let configPluginRegistered = false;

/** Identity helper providing TypeScript autocompletion in `sunx.config.ts`. */
export function defineConfig(config: SunxCliConfig): SunxCliConfig {
  if (!isPlainObject(config)) {
    throw new CliConfigError("defineConfig() expects a plain configuration object.");
  }
  return config;
}

function isPlainObject(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function isStringArray(value: unknown): value is string[] {
  return Array.isArray(value) && value.every((item) => typeof item === "string");
}

function ensureSelfConfigPlugin(): void {
  if (configPluginRegistered) return;
  const candidates = [
    resolve(import.meta.dir, "..", "index.js"),
    resolve(import.meta.dir, "..", "index.ts"),
    resolve(import.meta.dir, "..", "..", "dist", "index.js"),
    resolve(import.meta.dir, "..", "..", "index.ts"),
  ];
  const resolvedSelf = candidates.find((candidate) => existsSync(candidate));
  if (!resolvedSelf) return;
  configPluginRegistered = true;
  Bun.plugin({
    name: "sunx-cli-config-self-resolve",
    setup(build) {
      build.onResolve({ filter: /^@sunxjs\/cli$/ }, () => ({ path: resolvedSelf }));
    },
  });
}

function assertValidConfig(raw: unknown, source: string): SunxCliConfig {
  if (!isPlainObject(raw)) {
    throw new CliConfigError(`Config file "${source}" must export a plain object.`);
  }
  if (
    raw.sourceRoot !== undefined &&
    (typeof raw.sourceRoot !== "string" || raw.sourceRoot.trim() === "")
  ) {
    throw new CliConfigError(`Config "sourceRoot" in "${source}" must be a non-empty string.`);
  }
  if (
    raw.entryFile !== undefined &&
    (typeof raw.entryFile !== "string" || raw.entryFile.trim() === "")
  ) {
    throw new CliConfigError(`Config "entryFile" in "${source}" must be a non-empty string.`);
  }
  if (raw.globalPrefix !== undefined && typeof raw.globalPrefix !== "string") {
    throw new CliConfigError(`Config "globalPrefix" in "${source}" must be a string.`);
  }
  if (raw.transform !== undefined && typeof raw.transform !== "boolean") {
    throw new CliConfigError(`Config "transform" in "${source}" must be a boolean.`);
  }
  if (raw.generate !== undefined) {
    if (!isPlainObject(raw.generate)) {
      throw new CliConfigError(`Config "generate" in "${source}" must be an object.`);
    }
    if (raw.generate.flat !== undefined && typeof raw.generate.flat !== "boolean") {
      throw new CliConfigError(`Config "generate.flat" in "${source}" must be a boolean.`);
    }
    if (raw.generate.spec !== undefined && typeof raw.generate.spec !== "boolean") {
      throw new CliConfigError(`Config "generate.spec" in "${source}" must be a boolean.`);
    }
  }
  if (raw.start !== undefined) {
    if (!isPlainObject(raw.start)) {
      throw new CliConfigError(`Config "start" in "${source}" must be an object.`);
    }
    if (
      raw.start.port !== undefined &&
      (typeof raw.start.port !== "number" ||
        !Number.isInteger(raw.start.port) ||
        raw.start.port <= 0 ||
        raw.start.port > 65535)
    ) {
      throw new CliConfigError(
        `Config "start.port" in "${source}" must be an integer between 1 and 65535.`,
      );
    }
    if (raw.start.hot !== undefined && typeof raw.start.hot !== "boolean") {
      throw new CliConfigError(`Config "start.hot" in "${source}" must be a boolean.`);
    }
    if (raw.start.envFile !== undefined && !isStringArray(raw.start.envFile)) {
      throw new CliConfigError(
        `Config "start.envFile" in "${source}" must be an array of strings.`,
      );
    }
  }
  if (raw.build !== undefined) {
    if (!isPlainObject(raw.build)) {
      throw new CliConfigError(`Config "build" in "${source}" must be an object.`);
    }
    if (
      raw.build.outdir !== undefined &&
      (typeof raw.build.outdir !== "string" || raw.build.outdir.trim() === "")
    ) {
      throw new CliConfigError(`Config "build.outdir" in "${source}" must be a non-empty string.`);
    }
    if (raw.build.minify !== undefined && typeof raw.build.minify !== "boolean") {
      throw new CliConfigError(`Config "build.minify" in "${source}" must be a boolean.`);
    }
    if (
      raw.build.sourcemap !== undefined &&
      (typeof raw.build.sourcemap !== "string" || !VALID_SOURCEMAPS.has(raw.build.sourcemap))
    ) {
      throw new CliConfigError(
        `Config "build.sourcemap" in "${source}" must be one of none, linked, external, inline.`,
      );
    }
    if (raw.build.external !== undefined && !isStringArray(raw.build.external)) {
      throw new CliConfigError(
        `Config "build.external" in "${source}" must be an array of strings.`,
      );
    }
    if (raw.build.assets !== undefined && !isStringArray(raw.build.assets)) {
      throw new CliConfigError(`Config "build.assets" in "${source}" must be an array of strings.`);
    }
    if (
      raw.build.target !== undefined &&
      (typeof raw.build.target !== "string" || raw.build.target.trim() === "")
    ) {
      throw new CliConfigError(`Config "build.target" in "${source}" must be a non-empty string.`);
    }
    if (raw.build.compile !== undefined && typeof raw.build.compile !== "boolean") {
      throw new CliConfigError(`Config "build.compile" in "${source}" must be a boolean.`);
    }
    if (raw.build.aot !== undefined && typeof raw.build.aot !== "boolean") {
      throw new CliConfigError(`Config "build.aot" in "${source}" must be a boolean.`);
    }
    if (raw.build.trim !== undefined && typeof raw.build.trim !== "boolean") {
      throw new CliConfigError(`Config "build.trim" in "${source}" must be a boolean.`);
    }
    if (raw.build.bytecode !== undefined && typeof raw.build.bytecode !== "boolean") {
      throw new CliConfigError(`Config "build.bytecode" in "${source}" must be a boolean.`);
    }
  }
  return raw as SunxCliConfig;
}

function findConfigFile(startDir: string): {
  readonly configPath?: string;
  readonly projectRoot: string;
} {
  let dir = resolve(startDir);
  while (true) {
    for (const filename of CONFIG_FILENAMES) {
      const candidate = join(dir, filename);
      if (existsSync(candidate)) {
        return { configPath: candidate, projectRoot: dir };
      }
    }
    if (existsSync(join(dir, "package.json"))) {
      return { projectRoot: dir };
    }
    const parent = dirname(dir);
    if (parent === dir) {
      return { projectRoot: resolve(startDir) };
    }
    dir = parent;
  }
}

/**
 * Loads `sunx.config.ts` / `sunx.config.js` / `sunx.json` starting from `cwd` and stopping
 * at the nearest `package.json`. Resolves `@sunxjs/cli` to this CLI package so configs load
 * even before `bun install` has been run.
 */
export async function loadCliConfig(
  cwd: string,
  explicitPath?: string,
): Promise<ResolvedCliConfig> {
  let configPath: string | undefined;
  let projectRoot: string;

  if (explicitPath !== undefined) {
    const resolved = isAbsolute(explicitPath) ? explicitPath : resolve(cwd, explicitPath);
    if (!existsSync(resolved)) {
      throw new CliConfigError(`Config file not found: "${explicitPath}".`);
    }
    configPath = resolved;
    projectRoot = dirname(resolved);
  } else {
    const found = findConfigFile(cwd);
    configPath = found.configPath;
    projectRoot = found.projectRoot;
  }

  if (configPath === undefined) {
    return {
      config: { sourceRoot: "src", entryFile: "main" },
      configPath: undefined,
      projectRoot,
    };
  }

  let loaded: unknown;
  try {
    if (configPath.endsWith(".json")) {
      loaded = await Bun.file(configPath).json();
    } else {
      ensureSelfConfigPlugin();
      const { mtimeMs } = statSync(configPath);
      const url = new URL(pathToFileURL(configPath).href);
      url.searchParams.set("t", String(mtimeMs));
      const mod = (await import(url.href)) as {
        readonly default?: unknown;
      };
      const value = mod.default;
      loaded = typeof value === "function" ? await (value as () => unknown)() : value;
    }
  } catch (cause) {
    if (cause instanceof CliConfigError) throw cause;
    throw new CliConfigError(
      `Failed to load config file "${configPath}": ${cause instanceof Error ? cause.message : String(cause)}`,
      { cause },
    );
  }

  const validated = assertValidConfig(loaded, configPath);
  return {
    config: {
      ...validated,
      sourceRoot: validated.sourceRoot ?? "src",
      entryFile: validated.entryFile ?? "main",
    },
    configPath,
    projectRoot,
  };
}
