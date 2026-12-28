import { existsSync } from "node:fs";
import { join } from "node:path";
import { loadCliConfig } from "../config.ts";
import { createColors, type CliIo } from "../io.ts";
import { hasTransformPreload } from "./start.ts";

export type DoctorStatus = "pass" | "warn" | "fail";

export interface DoctorCheck {
  readonly name: string;
  readonly status: DoctorStatus;
  readonly message: string;
}

export interface DoctorReport {
  readonly checks: readonly DoctorCheck[];
  readonly ok: boolean;
}

export interface DoctorOptions {
  readonly json?: boolean;
  readonly configPath?: string;
}

function parseSemverTuple(version: string): readonly [number, number, number] {
  const match = /(\d+)\.(\d+)\.(\d+)/.exec(version);
  if (!match) return [0, 0, 0];
  return [Number(match[1]), Number(match[2]), Number(match[3])];
}

/** Runs static environment and configuration health checks on a Sunx project. */
export async function runDoctor(options: DoctorOptions, io: CliIo): Promise<DoctorReport> {
  const checks: DoctorCheck[] = [];
  const colors = createColors(io.env, "stdout");

  // 1. Bun version >= 1.5.0
  const [maj, min] = parseSemverTuple(Bun.version);
  if (maj > 1 || (maj === 1 && min >= 5)) {
    checks.push({ name: "bun-version", status: "pass", message: `Bun ${Bun.version} (>= 1.5.0)` });
  } else {
    checks.push({
      name: "bun-version",
      status: "fail",
      message: `Bun ${Bun.version} is below required >= 1.5.0`,
    });
  }

  // 2. CLI config & entry file
  const { config, configPath, projectRoot } = await loadCliConfig(io.cwd, options.configPath);
  checks.push({
    name: "cli-config",
    status: configPath ? "pass" : "warn",
    message: configPath
      ? `Found ${configPath}`
      : "No sunx.config.ts / sunx.json found (using defaults)",
  });

  const entryCandidates = [
    join(projectRoot, config.sourceRoot, config.entryFile),
    join(projectRoot, config.sourceRoot, `${config.entryFile}.ts`),
    join(projectRoot, config.sourceRoot, `${config.entryFile}.js`),
  ];
  const entryHit = entryCandidates.find((p) => existsSync(p));
  checks.push({
    name: "entry-file",
    status: entryHit ? "pass" : "warn",
    message: entryHit
      ? `Entry found at ${entryHit}`
      : `Entry not found under ${join(config.sourceRoot, config.entryFile)}`,
  });

  // 3. Transform preload alignment
  const preloadPresent = hasTransformPreload(projectRoot);
  if (config.transform === true && !preloadPresent) {
    checks.push({
      name: "transform-preload",
      status: "warn",
      message:
        'config.transform is true, but bunfig.toml lacks top-level preload = ["@sunxjs/transform/preload"].',
    });
  } else if (config.transform === false && preloadPresent) {
    checks.push({
      name: "transform-preload",
      status: "warn",
      message: "bunfig.toml loads @sunxjs/transform/preload even though config.transform is false.",
    });
  } else {
    checks.push({
      name: "transform-preload",
      status: "pass",
      message: preloadPresent
        ? "Transform preload is enabled in bunfig.toml"
        : "Transform preload not required",
    });
  }

  // 4. @sunxjs/* version skew check
  const pkgPath = join(projectRoot, "package.json");
  if (existsSync(pkgPath)) {
    const pkg = (await Bun.file(pkgPath).json()) as {
      dependencies?: Record<string, string>;
      devDependencies?: Record<string, string>;
    };
    const sunxDeps = new Map<string, string>();
    for (const map of [pkg.dependencies, pkg.devDependencies]) {
      if (!map) continue;
      for (const [k, v] of Object.entries(map)) {
        if (k.startsWith("@sunxjs/") && v !== "workspace:*") sunxDeps.set(k, v);
      }
    }
    const versions = new Set(sunxDeps.values());
    if (versions.size > 1) {
      checks.push({
        name: "version-alignment",
        status: "warn",
        message: `Multiple @sunxjs/* versions detected: ${[...sunxDeps.entries()].map(([k, v]) => `${k}@${v}`).join(", ")}`,
      });
    } else {
      checks.push({
        name: "version-alignment",
        status: "pass",
        message:
          sunxDeps.size > 0
            ? `${sunxDeps.size} @sunxjs/* package(s) aligned`
            : "No pinned @sunxjs/* drift",
      });
    }
  } else {
    checks.push({
      name: "package-json",
      status: "warn",
      message: `No package.json in ${projectRoot}`,
    });
  }

  // 5. tsconfig.json strict mode
  const tsconfigPath = join(projectRoot, "tsconfig.json");
  if (existsSync(tsconfigPath)) {
    try {
      const text = await Bun.file(tsconfigPath).text();
      const hasStrict = /"strict"\s*:\s*true/.test(text);
      checks.push({
        name: "tsconfig-strict",
        status: hasStrict ? "pass" : "warn",
        message: hasStrict
          ? "tsconfig.json enables strict: true"
          : "Consider enabling strict: true in tsconfig.json",
      });
    } catch {
      checks.push({
        name: "tsconfig-strict",
        status: "warn",
        message: "Could not read tsconfig.json",
      });
    }
  } else {
    checks.push({ name: "tsconfig-strict", status: "warn", message: "No tsconfig.json found" });
  }

  const ok = !checks.some((c) => c.status === "fail");
  if (options.json) {
    io.stdout(JSON.stringify({ ok, checks }, null, 2));
  } else {
    for (const c of checks) {
      const badge =
        c.status === "pass"
          ? colors.green("PASS")
          : c.status === "warn"
            ? colors.yellow("WARN")
            : colors.red("FAIL");
      io.stdout(`[${badge}] ${c.name}: ${c.message}`);
    }
  }
  return { checks, ok };
}
