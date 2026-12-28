import { existsSync, readFileSync } from "node:fs";
import { isAbsolute, join, resolve } from "node:path";
import { loadCliConfig } from "../config.ts";
import { CliConfigError, CliUsageError } from "../errors.ts";
import { createColors, type CliIo } from "../io.ts";

const TRANSFORM_PRELOAD = "@sunxjs/transform/preload";

function stripTomlComment(line: string): string {
  let quote: string | undefined;
  for (let i = 0; i < line.length; i++) {
    const ch = line[i]!;
    if (quote) {
      if (quote === '"' && ch === "\\") {
        i++;
        continue;
      }
      if (ch === quote) quote = undefined;
      continue;
    }
    if (ch === '"' || ch === "'") {
      quote = ch;
    } else if (ch === "#") {
      return line.slice(0, i);
    }
  }
  return line;
}

/** Checks whether top-level `preload` in `bunfig.toml` already registers `@sunxjs/transform/preload`. */
export function hasTransformPreload(projectRoot: string): boolean {
  const bunfigPath = join(projectRoot, "bunfig.toml");
  if (!existsSync(bunfigPath)) return false;
  const content = readFileSync(bunfigPath, "utf8");
  let inPreloadArray = false;
  for (const rawLine of content.split(/\r?\n/)) {
    const line = stripTomlComment(rawLine).trim();
    if (!line) continue;
    if (!inPreloadArray && line.startsWith("[")) {
      // Stop after leaving the top-level TOML table; `[test].preload` does not apply to `bun start`.
      break;
    }
    if (inPreloadArray) {
      if (line.includes(TRANSFORM_PRELOAD)) return true;
      if (line.includes("]")) inPreloadArray = false;
      continue;
    }
    const match = /^preload\s*=\s*(.+)$/.exec(line);
    if (!match) continue;
    const rhs = match[1]!;
    if (rhs.includes(TRANSFORM_PRELOAD)) return true;
    if (rhs.startsWith("[") && !rhs.includes("]")) {
      inPreloadArray = true;
    }
  }
  return false;
}

export interface StartProjectOptions {
  readonly watch?: boolean;
  readonly hot?: boolean;
  readonly debug?: string | boolean;
  readonly port?: number;
  readonly envFiles?: readonly string[];
  readonly configPath?: string;
  readonly appArgs?: readonly string[];
}

export function resolveEntryPath(
  projectRoot: string,
  sourceRoot: string,
  entryFile: string,
): string {
  const candidates =
    entryFile.endsWith(".ts") || entryFile.endsWith(".js")
      ? [entryFile]
      : [`${entryFile}.ts`, `${entryFile}.js`, entryFile];
  for (const candidate of candidates) {
    const abs = resolve(projectRoot, sourceRoot, candidate);
    if (existsSync(abs)) return abs;
  }
  throw new CliConfigError(
    `Entry file not found under "${join(sourceRoot, entryFile)}" in "${projectRoot}".`,
  );
}

/** Runs the application entry file directly with `bun`, forwarding signals and exit code. */
export async function startProject(options: StartProjectOptions, io: CliIo): Promise<number> {
  if (options.watch && options.hot) {
    throw new CliUsageError("Cannot combine --watch and --hot; pick one.");
  }

  const { config, projectRoot } = await loadCliConfig(io.cwd, options.configPath);
  const useHot = options.hot ?? (options.watch ? false : (config.start?.hot ?? false));
  const entryPath = resolveEntryPath(projectRoot, config.sourceRoot, config.entryFile);

  const envFiles =
    options.envFiles && options.envFiles.length > 0
      ? options.envFiles
      : (config.start?.envFile ?? []);

  const bunArgs: string[] = [];
  if (options.watch) bunArgs.push("--watch");
  if (useHot) bunArgs.push("--hot");
  if (config.transform === true && !hasTransformPreload(projectRoot)) {
    bunArgs.push(`--preload=${TRANSFORM_PRELOAD}`);
  }
  if (options.debug === true) {
    bunArgs.push("--inspect");
  } else if (typeof options.debug === "string" && options.debug.length > 0) {
    bunArgs.push(`--inspect=${options.debug}`);
  }

  const envBase = options.envFiles && options.envFiles.length > 0 ? io.cwd : projectRoot;
  for (const file of envFiles) {
    const abs = isAbsolute(file) ? file : resolve(envBase, file);
    if (!existsSync(abs)) {
      throw new CliConfigError(`Environment file not found: "${file}".`);
    }
    bunArgs.push(`--env-file=${abs}`);
  }

  bunArgs.push(entryPath);
  if (options.appArgs && options.appArgs.length > 0) {
    bunArgs.push(...options.appArgs);
  }

  const env: Record<string, string | undefined> = {
    ...io.env,
    ...(useHot ? { SUNX_HMR: "1" } : {}),
  };
  const resolvedPort = options.port ?? config.start?.port;
  if (resolvedPort !== undefined) {
    if (!Number.isInteger(resolvedPort) || resolvedPort <= 0 || resolvedPort > 65535) {
      throw new CliUsageError(
        `--port must be an integer between 1 and 65535 (got "${resolvedPort}").`,
      );
    }
    env.PORT = String(resolvedPort);
  }

  const colors = createColors(io.env, "stdout");
  io.stdout(colors.dim(`> bun ${bunArgs.join(" ")}`));

  const proc = Bun.spawn([process.execPath, ...bunArgs], {
    cwd: projectRoot,
    env,
    stdout: "inherit",
    stderr: "inherit",
    stdin: "inherit",
  });

  const forwardTerm = (): void => {
    proc.kill("SIGTERM");
  };
  const forwardInt = (): void => {
    if (!process.stdin.isTTY) {
      proc.kill("SIGINT");
    }
  };
  process.on("SIGTERM", forwardTerm);
  process.on("SIGINT", forwardInt);
  try {
    return await proc.exited;
  } finally {
    process.off("SIGTERM", forwardTerm);
    process.off("SIGINT", forwardInt);
  }
}
