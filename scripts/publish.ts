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
const registry = "https://registry.npmjs.org/";

export function parsePublishArgs(args: string[]) {
  let dryRun = false;
  let tag: string | undefined;
  for (const arg of args) {
    if (arg === "--dry-run") dryRun = true;
    else if (arg.startsWith("--tag=") && tag === undefined) {
      tag = arg.slice(6);
      if (!/^[A-Za-z][A-Za-z0-9._-]*$/.test(tag)) throw new Error("Invalid npm dist-tag.");
    } else {
      throw new Error("Usage: bun run scripts/publish.ts [--dry-run] [--tag=<dist-tag>]");
    }
  }
  return { dryRun, tag };
}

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

type RegistryFetch = (url: string, init: RequestInit) => Promise<Response>;

export async function checkNpmIdentity(token: string | undefined, request: RegistryFetch = fetch) {
  if (!token?.trim()) throw new Error("Missing Actions secret NPM_TOKEN for npm publication.");
  const res = await request(`${registry}-/whoami`, {
    headers: { authorization: `Bearer ${token}` },
    redirect: "error",
    signal: AbortSignal.timeout(15_000),
  });
  if (res.status === 401 || res.status === 403) {
    throw new Error(
      `npm identity rejected (HTTP ${res.status}). Check NPM_TOKEN validity and access.`,
    );
  }
  if (!res.ok || !((await res.json()) as { username?: string }).username) {
    throw new Error(`npm identity check failed (HTTP ${res.status}). Check registry availability.`);
  }
}

export async function isAlreadyPublished(
  name: string,
  version: string,
  request: RegistryFetch = fetch,
) {
  const res = await request(
    `${registry}${encodeURIComponent(name)}/${encodeURIComponent(version)}`,
    {
      redirect: "error",
      signal: AbortSignal.timeout(15_000),
    },
  );
  if (res.status === 404) return false;
  if (res.status !== 200)
    throw new Error(`npm lookup failed for ${name}@${version} (HTTP ${res.status}).`);
  const pkg = (await res.json()) as PackageManifest;
  if (pkg.name !== name || pkg.version !== version) {
    throw new Error(`Unexpected npm metadata for ${name}@${version}.`);
  }
  return true;
}

export function publishCommand({ dryRun, tag }: ReturnType<typeof parsePublishArgs>) {
  const cmd = [
    process.execPath,
    "publish",
    "--registry",
    registry,
    "--access",
    "public",
    "--no-progress",
  ];
  if (dryRun) cmd.push("--dry-run", "--quiet");
  if (tag) cmd.push("--tag", tag);
  return cmd;
}

async function main() {
  const options = parsePublishArgs(Bun.argv.slice(2));
  const packages = topologicalOrder(await loadWorkspaces());
  const prefix = options.dryRun ? "[DRY-RUN] " : "";
  console.log(
    `${prefix}Publishing ${packages.length} packages in topological order (Bun ${Bun.version}).`,
  );
  for (const { dir, manifest } of packages) {
    if (!existsSync(join(dir, "dist"))) {
      throw new Error(`[${manifest.name}] Missing dist/ directory. Run "bun run build" first.`);
    }
  }
  if (!options.dryRun && process.env.GITHUB_ACTIONS === "true") {
    await checkNpmIdentity(process.env.NPM_CONFIG_TOKEN);
    console.log(
      "npm identity verified. Write permissions are checked when publishing each package.",
    );
  }

  const cmd = publishCommand(options);
  let skipped = 0;
  for (const {
    dir,
    manifest: { name, version },
  } of packages) {
    if (!options.dryRun && (await isAlreadyPublished(name, version))) {
      console.log(`Skipping ${name}@${version}: already published.`);
      skipped++;
      continue;
    }
    console.log(`${prefix}${name}@${version} (tag: ${options.tag ?? "latest"})`);
    const proc = Bun.spawn(cmd, { cwd: dir, stdout: "inherit", stderr: "inherit" });
    const code = await proc.exited;
    if (code !== 0) {
      throw new Error(
        `${prefix}bun publish failed for ${name}@${version} (exit ${code}). See the registry error above.` +
          (options.dryRun
            ? ""
            : " For 403, check package write access and the npm organization's 2FA policy."),
      );
    }
  }
  console.log(`${prefix}Completed: ${packages.length - skipped} processed, ${skipped} skipped.`);
}

if (import.meta.main) await main();
