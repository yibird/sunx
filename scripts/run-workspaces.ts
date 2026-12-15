import { join, resolve } from "node:path";

const repoRoot = resolve(import.meta.dir, "..");
const mode = Bun.argv[2];

if (mode !== "typecheck" && mode !== "test" && mode !== "test:coverage") {
  console.error("Usage: bun run scripts/run-workspaces.ts <typecheck|test|test:coverage>");
  process.exit(1);
}

const rootPkg = (await Bun.file(join(repoRoot, "package.json")).json()) as {
  readonly workspaces: readonly string[];
};

async function runStep(label: string, cmd: readonly string[], cwd: string): Promise<void> {
  const proc = Bun.spawn([...cmd], {
    cwd,
    stdout: "inherit",
    stderr: "inherit",
  });
  const code = await proc.exited;
  if (code !== 0) {
    console.error(`\n✗ [${label}] exited with code ${code}`);
    process.exit(code);
  }
}

if (mode === "typecheck") {
  for (const ws of rootPkg.workspaces) {
    await runStep(ws, [process.execPath, "check", "-p", ws], repoRoot);
  }
  await runStep(
    "root configs & scripts",
    [
      process.execPath,
      "check",
      "vite.config.ts",
      "commitlint.config.ts",
      "scripts/build.ts",
      "scripts/run-workspaces.ts",
      "scripts/verify-pack.ts",
      "scripts/publish.ts",
    ],
    repoRoot,
  );
} else {
  for (const ws of rootPkg.workspaces) {
    await runStep(ws, [process.execPath, "run", mode], join(repoRoot, ws));
  }
}
