import { copyFileSync, existsSync, mkdirSync, rmSync } from "node:fs";
import { join, resolve } from "node:path";

interface ExportEntry {
  readonly types: string;
  readonly default: string;
}

interface PackageManifest {
  readonly name: string;
  readonly version: string;
  readonly exports?: Readonly<Record<string, ExportEntry | string>>;
  readonly bin?: Readonly<Record<string, string>>;
  readonly dependencies?: Readonly<Record<string, string>>;
  readonly peerDependencies?: Readonly<Record<string, string>>;
}

interface WorkspacePackage {
  readonly dir: string;
  readonly folder: string;
  readonly manifest: PackageManifest;
  readonly srcRoot: string;
  readonly entrypoints: readonly string[];
  readonly internalDeps: readonly string[];
}

const repoRoot = resolve(import.meta.dir, "..");
const cacheDir = join(repoRoot, ".cache", "tsc-build-configs");

async function loadWorkspaces(): Promise<WorkspacePackage[]> {
  const rootPkg = (await Bun.file(join(repoRoot, "package.json")).json()) as {
    readonly workspaces: readonly string[];
  };
  const loaded: WorkspacePackage[] = [];
  const names = new Set<string>();

  for (const relDir of rootPkg.workspaces) {
    const dir = join(repoRoot, relDir);
    const manifest = (await Bun.file(join(dir, "package.json")).json()) as PackageManifest;
    names.add(manifest.name);
    const hasRootIndex = existsSync(join(dir, "index.ts"));
    const srcRoot = hasRootIndex ? dir : join(dir, "src");

    const entrySet = new Set<string>();
    const addDistTarget = (distPath: string): void => {
      const rel = distPath.replace(/^\.\/dist\//, "").replace(/\.js$/, ".ts");
      const sourcePath = join(srcRoot, rel);
      if (!existsSync(sourcePath)) {
        throw new Error(
          `[${manifest.name}] Missing source entrypoint "${sourcePath}" for dist target "${distPath}".`,
        );
      }
      entrySet.add(sourcePath);
    };

    if (manifest.exports) {
      for (const value of Object.values(manifest.exports)) {
        const target = typeof value === "string" ? value : value.default;
        addDistTarget(target);
      }
    }
    if (manifest.bin) {
      for (const target of Object.values(manifest.bin)) {
        addDistTarget(target);
      }
    }

    loaded.push({
      dir,
      folder: relDir.replace(/[\\/]/g, "-"),
      manifest,
      srcRoot,
      entrypoints: [...entrySet],
      internalDeps: [],
    });
  }

  return loaded.map((pkg) => {
    const deps = new Set<string>();
    for (const map of [pkg.manifest.dependencies, pkg.manifest.peerDependencies]) {
      if (!map) continue;
      for (const dep of Object.keys(map)) {
        if (names.has(dep) && dep !== pkg.manifest.name) deps.add(dep);
      }
    }
    return { ...pkg, internalDeps: [...deps] };
  });
}

function topologicalWaves(packages: readonly WorkspacePackage[]): WorkspacePackage[][] {
  const remaining = new Map(packages.map((p) => [p.manifest.name, p]));
  const built = new Set<string>();
  const waves: WorkspacePackage[][] = [];

  while (remaining.size > 0) {
    const wave: WorkspacePackage[] = [];
    for (const pkg of remaining.values()) {
      if (pkg.internalDeps.every((d) => built.has(d))) {
        wave.push(pkg);
      }
    }
    if (wave.length === 0) {
      throw new Error(
        `Circular workspace dependency detected: ${[...remaining.keys()].join(", ")}`,
      );
    }
    wave.sort((a, b) => a.manifest.name.localeCompare(b.manifest.name));
    waves.push(wave);
    for (const pkg of wave) {
      remaining.delete(pkg.manifest.name);
      built.add(pkg.manifest.name);
    }
  }
  return waves;
}

const RELATIVE_TS_FROM = /((?:from|import)\s+["'])(\.\.?\/[^"']+?)\.([cm]?)ts(["'])/g;
const RELATIVE_TS_DYNAMIC = /(import\s*\(\s*["'])(\.\.?\/[^"']+?)\.([cm]?)ts(["']\s*\))/g;

async function rewriteDtsExtensions(
  distDir: string,
): Promise<{ jsCount: number; dtsCount: number }> {
  let jsCount = 0;
  let dtsCount = 0;
  for await (const _ of new Bun.Glob("**/*.js").scan(distDir)) {
    jsCount++;
  }
  for await (const rel of new Bun.Glob("**/*.d.ts").scan(distDir)) {
    const file = join(distDir, rel);
    const original = await Bun.file(file).text();
    const updated = original
      .replace(RELATIVE_TS_FROM, "$1$2.$3js$4")
      .replace(RELATIVE_TS_DYNAMIC, "$1$2.$3js$4");
    if (updated !== original) {
      await Bun.write(file, updated);
    }
    dtsCount++;
  }
  return { jsCount, dtsCount };
}

async function ensureShebang(sourceFile: string, distFile: string): Promise<void> {
  const srcText = await Bun.file(sourceFile).text();
  if (!srcText.startsWith("#!")) return;
  const shebang = srcText.slice(0, srcText.indexOf("\n") + 1);
  const distText = await Bun.file(distFile).text();
  if (!distText.startsWith("#!")) {
    await Bun.write(distFile, shebang + distText);
  }
}

async function buildPackage(pkg: WorkspacePackage): Promise<void> {
  const started = performance.now();
  const distDir = join(pkg.dir, "dist");
  rmSync(distDir, { recursive: true, force: true });

  // Keep per-package LICENSE synced with root LICENSE
  const rootLicense = join(repoRoot, "LICENSE");
  const pkgLicense = join(pkg.dir, "LICENSE");
  if (existsSync(rootLicense)) {
    copyFileSync(rootLicense, pkgLicense);
  }

  mkdirSync(cacheDir, { recursive: true });
  const tempTsconfig = join(cacheDir, `tsconfig.${pkg.folder}.json`);
  // Emit 1-to-1 ESM .js + .js.map + .d.ts + .d.ts.map in one pass:
  // - Preserves exact class/Error names (no bundler `Error2` suffix mangling)
  // - Guarantees single-instance module sharing across root and subpath exports
  // - Lowers TC39 decorators via target ES2022 while rewriting relative .ts -> .js
  const config = {
    extends: join(pkg.dir, "tsconfig.json"),
    compilerOptions: {
      noEmit: false,
      target: "ES2022",
      declaration: true,
      declarationMap: true,
      sourceMap: true,
      rewriteRelativeImportExtensions: true,
      rootDir: pkg.srcRoot,
      outDir: distDir,
    },
    files: [...pkg.entrypoints],
  };
  await Bun.write(tempTsconfig, JSON.stringify(config, null, 2));

  try {
    const tscBin = join(
      repoRoot,
      "node_modules",
      ".bin",
      process.platform === "win32" ? "tsc.exe" : "tsc",
    );
    const cmd = existsSync(tscBin)
      ? [tscBin, "-p", tempTsconfig]
      : [process.execPath, "x", "tsc", "-p", tempTsconfig];
    const proc = Bun.spawn(cmd, {
      cwd: repoRoot,
      stdout: "pipe",
      stderr: "pipe",
    });
    const [stdout, stderr, code] = await Promise.all([
      new Response(proc.stdout).text(),
      new Response(proc.stderr).text(),
      proc.exited,
    ]);
    if (code !== 0) {
      throw new Error(
        `[${pkg.manifest.name}] tsc emit failed (exit ${code}):\n${stdout}\n${stderr}`,
      );
    }
  } finally {
    rmSync(tempTsconfig, { force: true });
  }

  // Preserve shebang on CLI binaries
  if (pkg.manifest.bin) {
    for (const target of Object.values(pkg.manifest.bin)) {
      const distFile = join(pkg.dir, target);
      const srcRel = target.replace(/^\.\/dist\//, "").replace(/\.js$/, ".ts");
      await ensureShebang(join(pkg.srcRoot, srcRel), distFile);
    }
  }

  const { jsCount, dtsCount } = await rewriteDtsExtensions(distDir);

  // Verify every declared export & bin artifact exists
  if (pkg.manifest.exports) {
    for (const [subpath, entry] of Object.entries(pkg.manifest.exports)) {
      if (typeof entry === "string") {
        const p = join(pkg.dir, entry);
        if (!existsSync(p)) {
          throw new Error(`[${pkg.manifest.name}] Missing export "${subpath}" -> ${entry}`);
        }
      } else {
        for (const [cond, target] of Object.entries(entry)) {
          const p = join(pkg.dir, target);
          if (!existsSync(p)) {
            throw new Error(
              `[${pkg.manifest.name}] Missing export "${subpath}" (${cond}) -> ${target}`,
            );
          }
        }
      }
    }
  }
  if (pkg.manifest.bin) {
    for (const [cmd, target] of Object.entries(pkg.manifest.bin)) {
      const p = join(pkg.dir, target);
      if (!existsSync(p)) {
        throw new Error(`[${pkg.manifest.name}] Missing bin "${cmd}" -> ${target}`);
      }
    }
  }

  const ms = Math.round(performance.now() - started);
  console.log(
    `  ✓ ${pkg.manifest.name.padEnd(24)} ${String(jsCount).padStart(2)} js, ${String(dtsCount).padStart(2)} d.ts  (${ms}ms)`,
  );
}

const totalStart = performance.now();
const packages = await loadWorkspaces();
const waves = topologicalWaves(packages);

console.log(`Building ${packages.length} packages across ${waves.length} dependency waves...`);
for (const wave of waves) {
  await Promise.all(wave.map((pkg) => buildPackage(pkg)));
}

try {
  rmSync(cacheDir, { recursive: true, force: true });
} catch {
  /* ignore */
}

console.log(
  `All ${packages.length} packages built in ${Math.round(performance.now() - totalStart)}ms.`,
);
