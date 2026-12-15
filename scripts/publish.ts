import { existsSync } from "node:fs";
import { join, resolve } from "node:path";

interface PackageManifest {
  readonly name: string;
  readonly version: string;
  readonly private?: boolean;
  readonly dependencies?: Readonly<Record<string, string>>;
  readonly peerDependencies?: Readonly<Record<string, string>>;
}

interface WorkspacePackage {
  readonly dir: string;
  readonly manifest: PackageManifest;
  readonly internalDeps: readonly string[];
}

const repoRoot = resolve(import.meta.dir, "..");
const args = new Set(Bun.argv.slice(2));
const dryRun = args.has("--dry-run");
const provenance = args.has("--provenance");
const tagFlag = Bun.argv.find((a) => a.startsWith("--tag="));
const tag = tagFlag ? tagFlag.slice("--tag=".length) : undefined;

async function loadWorkspaces(): Promise<WorkspacePackage[]> {
  const rootPkg = (await Bun.file(join(repoRoot, "package.json")).json()) as {
    readonly workspaces: readonly string[];
  };
  const list: WorkspacePackage[] = [];
  const names = new Set<string>();

  for (const ws of rootPkg.workspaces) {
    const dir = join(repoRoot, ws);
    const manifest = (await Bun.file(join(dir, "package.json")).json()) as PackageManifest;
    if (manifest.private) continue;
    names.add(manifest.name);
    list.push({ dir, manifest, internalDeps: [] });
  }

  return list.map((pkg) => {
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

function topologicalOrder(packages: readonly WorkspacePackage[]): WorkspacePackage[] {
  const remaining = new Map(packages.map((p) => [p.manifest.name, p]));
  const done = new Set<string>();
  const ordered: WorkspacePackage[] = [];

  while (remaining.size > 0) {
    const ready = [...remaining.values()]
      .filter((p) => p.internalDeps.every((d) => done.has(d)))
      .sort((a, b) => a.manifest.name.localeCompare(b.manifest.name));
    if (ready.length === 0) {
      throw new Error(`Circular dependency among: ${[...remaining.keys()].join(", ")}`);
    }
    for (const pkg of ready) {
      ordered.push(pkg);
      remaining.delete(pkg.manifest.name);
      done.add(pkg.manifest.name);
    }
  }
  return ordered;
}

async function isAlreadyPublished(name: string, version: string): Promise<boolean> {
  try {
    const res = await fetch(
      `https://registry.npmjs.org/${encodeURIComponent(name)}/${encodeURIComponent(version)}`,
    );
    return res.status === 200;
  } catch {
    return false;
  }
}

const packages = topologicalOrder(await loadWorkspaces());
console.log(
  `${dryRun ? "[DRY-RUN] " : ""}Publishing ${packages.length} packages in topological order...`,
);

for (const pkg of packages) {
  const { name, version } = pkg.manifest;
  if (!existsSync(join(pkg.dir, "dist"))) {
    throw new Error(`[${name}] Missing dist/ directory. Run "bun run build" first.`);
  }

  if (!dryRun && (await isAlreadyPublished(name, version))) {
    console.log(`  ↷ ${name}@${version} already published on npm, skipping.`);
    continue;
  }

  const cmd = [process.execPath, "publish", "--access", "public"];
  if (dryRun) cmd.push("--dry-run");
  if (provenance) cmd.push("--provenance");
  if (tag) cmd.push("--tag", tag);

  console.log(`  → ${name}@${version}`);
  const proc = Bun.spawn(cmd, {
    cwd: pkg.dir,
    stdout: "inherit",
    stderr: "inherit",
  });
  const code = await proc.exited;
  if (code !== 0) {
    throw new Error(`Failed to publish ${name}@${version} (exit ${code})`);
  }
}

console.log(
  `\n${dryRun ? "[DRY-RUN] " : ""}Completed publish sequence for ${packages.length} packages.`,
);
