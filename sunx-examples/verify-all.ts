import { existsSync, readdirSync, writeFileSync } from "node:fs";
import { join, resolve } from "node:path";

const root = resolve(import.meta.dir);
const outArgIdx = Bun.argv.indexOf("--out");
const outPath = outArgIdx >= 0 ? Bun.argv[outArgIdx + 1] : undefined;
const onlyArgIdx = Bun.argv.indexOf("--only");
const onlyFilter =
  onlyArgIdx >= 0
    ? new Set((Bun.argv[onlyArgIdx + 1] ?? "").split(",").filter(Boolean))
    : undefined;

const dirs = readdirSync(root, { withFileTypes: true })
  .filter((d) => d.isDirectory() && existsSync(join(root, d.name, "package.json")))
  .map((d) => d.name)
  .filter((name) => !onlyFilter || onlyFilter.has(name))
  .sort();

interface StepResult {
  ok: boolean;
  ms: number;
  stderr: string;
  stdout: string;
}

async function runStep(cwd: string, cmd: readonly string[]): Promise<StepResult> {
  const t0 = performance.now();
  const proc = Bun.spawn([...cmd], { cwd, stdout: "pipe", stderr: "pipe" });
  const [stdout, stderr, code] = await Promise.all([
    new Response(proc.stdout).text(),
    new Response(proc.stderr).text(),
    proc.exited,
  ]);
  return {
    ok: code === 0,
    ms: Math.round(performance.now() - t0),
    stdout: stdout.trim(),
    stderr: stderr.trim(),
  };
}

interface ProjectReport {
  name: string;
  install: StepResult;
  typecheck: StepResult;
  test: StepResult;
}

const results: ProjectReport[] = [];
console.log(`Verifying ${dirs.length} independent projects under ${root}...\n`);

for (const name of dirs) {
  const cwd = join(root, name);
  const install = await runStep(cwd, [process.execPath, "install", "--no-progress"]);
  const typecheck = install.ok
    ? await runStep(cwd, [process.execPath, "run", "typecheck"])
    : { ok: false, ms: 0, stdout: "", stderr: "skipped (install failed)" };
  const test = install.ok
    ? await runStep(cwd, [process.execPath, "run", "test"])
    : { ok: false, ms: 0, stdout: "", stderr: "skipped (install failed)" };

  results.push({ name, install, typecheck, test });
  const icon = (ok: boolean) => (ok ? "PASS" : "FAIL");
  console.log(
    `${name.padEnd(20)} install=${icon(install.ok)}(${install.ms}ms)  tc=${icon(typecheck.ok)}(${typecheck.ms}ms)  test=${icon(test.ok)}(${test.ms}ms)`,
  );
  if (!install.ok)
    console.log(`  [install err] ${(install.stdout + "\n" + install.stderr).trim().slice(0, 300)}`);
  if (!typecheck.ok && install.ok)
    console.log(`  [tc err] ${(typecheck.stdout + "\n" + typecheck.stderr).trim().slice(0, 500)}`);
  if (!test.ok && install.ok)
    console.log(`  [test err] ${(test.stdout + "\n" + test.stderr).trim().slice(0, 500)}`);
}

const summary = {
  total: results.length,
  installPass: results.filter((r) => r.install.ok).length,
  typecheckPass: results.filter((r) => r.typecheck.ok).length,
  testPass: results.filter((r) => r.test.ok).length,
  failed: results.filter((r) => !r.install.ok || !r.typecheck.ok || !r.test.ok).map((r) => r.name),
};

console.log("\n=== SUMMARY ===", JSON.stringify(summary, null, 2));
if (outPath) {
  writeFileSync(outPath, JSON.stringify({ summary, results }, null, 2));
}
if (summary.failed.length > 0) {
  process.exitCode = 1;
}
