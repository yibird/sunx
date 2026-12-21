import { existsSync, readdirSync, readFileSync } from "node:fs";
import { arch, platform, release } from "node:os";
import { join } from "node:path";
import { loadCliConfig } from "../config.ts";
import { createColors, type CliIo } from "../io.ts";
import { CLI_VERSION } from "../version.ts";

export interface EnvironmentInfo {
  readonly os: string;
  readonly arch: string;
  readonly bunVersion: string;
  readonly cliVersion: string;
  readonly configPath: string | undefined;
  readonly packages: Readonly<Record<string, string>>;
}

function readInstalledSunxPackages(projectRoot: string): Record<string, string> {
  const packages: Record<string, string> = {};
  const scopeDir = join(projectRoot, "node_modules", "@sunxjs");
  if (existsSync(scopeDir)) {
    for (const entry of readdirSync(scopeDir).sort()) {
      const manifestPath = join(scopeDir, entry, "package.json");
      if (!existsSync(manifestPath)) continue;
      try {
        const manifest = JSON.parse(readFileSync(manifestPath, "utf8")) as {
          readonly name?: string;
          readonly version?: string;
        };
        if (manifest.name && manifest.version) {
          packages[manifest.name] = manifest.version;
        }
      } catch {
        continue;
      }
    }
  }
  return packages;
}

/** Collects runtime, OS, config, and installed `@sunxjs/*` package version diagnostics. */
export async function collectEnvironmentInfo(cwd: string): Promise<EnvironmentInfo> {
  const { configPath, projectRoot } = await loadCliConfig(cwd);
  return {
    os: `${platform()} ${release()}`,
    arch: arch(),
    bunVersion: Bun.version,
    cliVersion: CLI_VERSION,
    configPath,
    packages: readInstalledSunxPackages(projectRoot),
  };
}

/** Prints formatted diagnostic information for bug reports and environment checks. */
export async function printEnvironmentInfo(io: CliIo): Promise<EnvironmentInfo> {
  const info = await collectEnvironmentInfo(io.cwd);
  const colors = createColors(io.env, "stdout");
  io.stdout(colors.bold("Sunx Environment"));
  io.stdout(`  OS:         ${info.os} (${info.arch})`);
  io.stdout(`  Bun:        ${info.bunVersion}`);
  io.stdout(`  @sunxjs/cli: ${info.cliVersion}`);
  io.stdout(`  Config:     ${info.configPath ?? "(default)"}`);

  const entries = Object.entries(info.packages);
  if (entries.length > 0) {
    io.stdout("");
    io.stdout(colors.bold("Installed @sunxjs/* packages"));
    for (const [name, version] of entries) {
      io.stdout(`  ${name.padEnd(24)} ${version}`);
    }
  }
  return info;
}
