import { expect, test } from "bun:test";
import { existsSync, mkdirSync, mkdtempSync, rmSync, symlinkSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { buildProject, createProcessIo, generateSchematic, scaffoldProject } from "../index.ts";

const cliPkgRoot = resolve(import.meta.dir, "..");
const repoRoot = resolve(cliPkgRoot, "..", "..");
const symlinkType = process.platform === "win32" ? "junction" : "dir";

function linkWorkspaceNodeModules(targetProjectDir: string, transform: boolean): void {
  const nm = join(targetProjectDir, "node_modules");
  const scopeDir = join(nm, "@sunxjs");
  const typesDir = join(nm, "@types");
  mkdirSync(scopeDir, { recursive: true });
  mkdirSync(typesDir, { recursive: true });

  const packagesToLink: readonly (readonly [string, string])[] = [
    ["core", join(repoRoot, "packages", "core")],
    ["http", join(repoRoot, "packages", "http")],
    ["http-cors", join(repoRoot, "middlewares", "cors")],
    ["http-health", join(repoRoot, "middlewares", "health")],
    ["http-helmet", join(repoRoot, "middlewares", "helmet")],
    ["logger", join(repoRoot, "packages", "logger")],
    ["cli", cliPkgRoot],
    ...(transform ? ([["transform", join(repoRoot, "packages", "transform")]] as const) : []),
  ];
  for (const [name, source] of packagesToLink) {
    symlinkSync(source, join(scopeDir, name), symlinkType);
  }

  symlinkSync(join(repoRoot, "node_modules", "@types", "bun"), join(typesDir, "bun"), symlinkType);
  const zodPath = join(cliPkgRoot, "node_modules", "zod");
  if (existsSync(zodPath)) {
    symlinkSync(zodPath, join(nm, "zod"), symlinkType);
  }
}

async function exec(cmd: readonly string[], cwd: string) {
  const proc = Bun.spawn([...cmd], { cwd, stdout: "pipe", stderr: "pipe" });
  const [stdout, stderr, code] = await Promise.all([
    new Response(proc.stdout).text(),
    new Response(proc.stderr).text(),
    proc.exited,
  ]);
  return { stdout, stderr, code };
}

function silentIo(cwd: string) {
  return createProcessIo({ cwd, env: { NO_COLOR: "1" }, stdout() {}, stderr() {} });
}

for (const scenario of [
  { label: "standard", template: "standard" as const, transform: false, withResource: false },
  {
    label: "standard-transform-with-resource",
    template: "standard" as const,
    transform: true,
    withResource: true,
  },
  { label: "minimal", template: "minimal" as const, transform: false, withResource: false },
]) {
  test(`scaffolded ${scenario.label} project passes fmt, lint, typecheck, test, and build offline`, async () => {
    const root = mkdtempSync(join(tmpdir(), `sunx-cli-e2e-${scenario.label}-`));
    try {
      const scaffold = await scaffoldProject(
        {
          name: `demo-${scenario.label}`,
          template: scenario.template,
          transform: scenario.transform,
          skipInstall: true,
          skipGit: true,
        },
        silentIo(root),
      );
      const appDir = scaffold.targetDir;
      linkWorkspaceNodeModules(appDir, scenario.transform);

      if (scenario.withResource) {
        await generateSchematic({ schematic: "resource", name: "orders" }, silentIo(appDir));
      }

      const fmt = await exec([process.execPath, "fmt", "--check"], appDir);
      expect(fmt.code, `bun fmt --check failed:\n${fmt.stdout}\n${fmt.stderr}`).toBe(0);

      const lint = await exec([process.execPath, "lint", "--max-warnings", "0"], appDir);
      expect(lint.code, `bun lint failed:\n${lint.stdout}\n${lint.stderr}`).toBe(0);

      const tc = await exec([process.execPath, "check"], appDir);
      expect(tc.code, `bun check failed:\n${tc.stdout}\n${tc.stderr}`).toBe(0);

      const tst = await exec([process.execPath, "test"], appDir);
      expect(tst.code, `bun test failed:\n${tst.stdout}\n${tst.stderr}`).toBe(0);

      const built = await buildProject({ transform: scenario.transform }, silentIo(appDir));
      expect(built.outputs.length).toBeGreaterThan(0);
      expect(existsSync(join(appDir, "dist", "main.js"))).toBe(true);
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  });
}
