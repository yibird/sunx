import { afterEach, expect, test } from "bun:test";
import { mkdtemp, readFile, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";

const packageRoot = join(import.meta.dir, "..");
const cliPath = join(packageRoot, "src", "cli.ts");
const fixturePath = join(import.meta.dir, "fixtures", "cli-entry.ts");
const tempDirs: string[] = [];

afterEach(async () => {
  for (const dir of tempDirs.splice(0)) {
    await rm(dir, { recursive: true, force: true });
  }
});

const runCli = async (args: readonly string[], cwd = packageRoot) => {
  const proc = Bun.spawn([process.execPath, cliPath, ...args], {
    cwd,
    stdout: "pipe",
    stderr: "pipe",
  });
  const [stdout, stderr, code] = await Promise.all([
    new Response(proc.stdout).text(),
    new Response(proc.stderr).text(),
    proc.exited,
  ]);
  return { stdout, stderr, code };
};

test("writes JSON to stdout", async () => {
  const result = await runCli([fixturePath, "--stdout"]);
  expect(result.code).toBe(0);
  expect(result.stderr).toBe("");

  const document = JSON.parse(result.stdout) as {
    openapi: string;
    info: { title: string };
    paths: Record<string, unknown>;
    tags: readonly { name: string; parent?: string }[];
  };
  expect(document.openapi).toBe("3.2.0");
  expect(document.info.title).toBe("CLI API");
  expect(document.paths["/cli"]).toBeDefined();
  expect(document.paths["/external"]).toBeDefined();
  expect(document.tags).toContainEqual({ name: "Cli", parent: "System" });
});

test("writes YAML with --format yaml and via --export factory", async () => {
  const yamlResult = await runCli([fixturePath, "--stdout", "--format", "yaml"]);
  expect(yamlResult.code).toBe(0);
  const yamlDocument = Bun.YAML.parse(yamlResult.stdout) as {
    info: { title: string };
    paths: Record<string, unknown>;
  };
  expect(yamlDocument.info.title).toBe("CLI API");
  expect(yamlDocument.paths["/external"]).toBeDefined();

  const factoryResult = await runCli([fixturePath, "--stdout", "--export=factory"]);
  expect(factoryResult.code).toBe(0);
  expect((JSON.parse(factoryResult.stdout) as { info: { title: string } }).info.title).toBe(
    "CLI API",
  );
});

test("infers YAML from the output extension and writes a file", async () => {
  const dir = await mkdtemp(join(tmpdir(), "sunx-openapi-cli-"));
  tempDirs.push(dir);
  const out = join(dir, "api.yaml");

  const result = await runCli([fixturePath, "--out", out]);
  expect(result.code).toBe(0);
  expect(result.stdout).toContain("wrote");

  const document = Bun.YAML.parse(await readFile(out, "utf8")) as {
    info: { title: string };
  };
  expect(document.info.title).toBe("CLI API");
});

test("reports usage and resolution failures", async () => {
  const help = await runCli(["--help"]);
  expect(help.code).toBe(0);
  expect(help.stdout).toContain("Usage: sunx-openapi");

  const missingEntry = await runCli(["--stdout"]);
  expect(missingEntry.code).toBe(1);
  expect(missingEntry.stderr).toContain("Usage: sunx-openapi");

  const missingFile = await runCli(["does-not-exist.ts", "--stdout"]);
  expect(missingFile.code).toBe(1);
  expect(missingFile.stderr).toContain("Cannot resolve does-not-exist.ts");

  const missingExport = await runCli([fixturePath, "--stdout", "--export=missing"]);
  expect(missingExport.code).toBe(1);
  expect(missingExport.stderr).toContain('no export "missing"');
});
