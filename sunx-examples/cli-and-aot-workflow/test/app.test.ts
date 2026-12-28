import { expect, test } from "bun:test";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { bundleWithTransform, runSunxCli } from "../src/index.ts";

test("CLI scaffolds a project, generates resources, runs doctor/build, and Bun.build + @sunxjs/transform bundles zero-annotation DI cleanly", async () => {
  const workDir = mkdtempSync(join(tmpdir(), "sunx-cli-e2e-"));
  const localTmp = resolve(import.meta.dir, "..", ".tmp-bundle-test");
  try {
    // 1. Scaffold a new app with `sunx new`
    const created = await runSunxCli(["new", "billing-svc", "--skip-install"], workDir);
    expect(created.code).toBe(0);
    const projectDir = join(workDir, "billing-svc");
    expect(existsSync(join(projectDir, "package.json"))).toBe(true);
    expect(existsSync(join(projectDir, "src", "main.ts"))).toBe(true);

    const scaffoldPkg = JSON.parse(readFileSync(join(projectDir, "package.json"), "utf8")) as {
      dependencies?: Record<string, string>;
      devDependencies?: Record<string, string>;
    };
    expect(scaffoldPkg.dependencies?.["@sunxjs/core"]).toBeDefined();
    expect(scaffoldPkg.dependencies?.["@sunxjs/http"]).toBeDefined();

    // 2. Generate a full resource (module + service + controller + schemas + e2e test)
    const genRes = await runSunxCli(["generate", "resource", "invoices"], projectDir);
    expect(genRes.code).toBe(0);
    expect(existsSync(join(projectDir, "src", "features", "invoices", "controller.ts"))).toBe(true);
    expect(readFileSync(join(projectDir, "src", "app.module.ts"), "utf8")).toContain(
      "InvoicesModule",
    );

    // 3. Run `sunx add --list` and `sunx doctor`
    const addList = await runSunxCli(["add", "--list"], projectDir);
    expect(addList.code).toBe(0);
    expect(addList.stdout).toContain("auth");
    expect(addList.stdout).toContain("drizzle");

    const doc = await runSunxCli(["doctor"], projectDir);
    expect(doc.stdout).toContain("bun-version");
    expect(doc.stdout).toContain("transform-preload");

    // 4. Build-time @sunxjs/transform plugin: compile zero-annotation constructor DI into standalone JS bundle and run WITHOUT --preload
    mkdirSync(localTmp, { recursive: true });
    const entry = join(localTmp, "app.ts");
    const outdir = join(localTmp, "out");
    await Bun.write(
      entry,
      `import { createApp, defineModule } from "@sunxjs/core";
class TaxRepo { rate() { return 0.1; } }
class BillingCalc {
  constructor(private readonly tax: TaxRepo) {}
  total(n: number) { return Math.round(n * (1 + this.tax.rate())); }
}
const app = createApp(defineModule({ name: "BundledDI", providers: [TaxRepo, BillingCalc], exports: [BillingCalc] }));
await app.init();
console.log("BUNDLED_TOTAL=" + app.get(BillingCalc).total(200));
await app.close();
`,
    );

    const buildRes = await bundleWithTransform(entry, outdir);
    expect(buildRes.success).toBe(true);
    const builtFile = buildRes.outputs[0]!.path;
    const proc = Bun.spawnSync([process.execPath, builtFile], {
      cwd: resolve(import.meta.dir, ".."),
      stdout: "pipe",
      stderr: "pipe",
    });
    expect(proc.exitCode).toBe(0);
    expect(proc.stdout.toString()).toContain("BUNDLED_TOTAL=220");
  } finally {
    rmSync(workDir, { recursive: true, force: true });
    rmSync(localTmp, { recursive: true, force: true });
  }
});
