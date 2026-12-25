import assert from "node:assert/strict";
import { execSync, spawnSync } from "node:child_process";
import {
  copyFileSync,
  existsSync,
  mkdtempSync,
  readFileSync,
  readdirSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { fileURLToPath } from "node:url";

const tests = fileURLToPath(new URL(".", import.meta.url));
const root = resolve(tests, "..");
const dir = mkdtempSync(join(tmpdir(), "sunx-http-types-"));
const registry = process.argv.includes("--npm");
const read = (file) => readFileSync(file, "utf8");
const manifest = (folder) => JSON.parse(read(join(folder, "package.json")));
const write = (name, data) => writeFileSync(join(dir, name), data);
const copy = (name) => copyFileSync(join(tests, name), join(dir, name));
const tsc = join(root, "node_modules/typescript/bin/tsc");
function invoke(command, args, cwd = dir) {
  const result = spawnSync(command, args, { cwd, encoding: "utf8", maxBuffer: 8_000_000 });
  if (result.error) throw result.error;
  return { code: result.status, text: result.stdout + result.stderr };
}
function run(command, args, cwd) {
  const result = invoke(command, args, cwd);
  assert.equal(result.code, 0, result.text);
  return result.text.trim();
}
const compiler = (...args) => invoke(process.execPath, [tsc, "--pretty", "false", ...args]);
function check(name, ...args) {
  const result = compiler("-p", "tsconfig.json", ...args);
  if (result.code !== 0) throw new Error(`${name}\n${result.text}`);
  console.log(name, "OK");
}
function install(dependencies) {
  write("package.json", JSON.stringify({ private: true, type: "module", dependencies }));
  execSync(
    "npm install --prefer-offline --ignore-scripts --no-audit --no-fund --fetch-retries=1 --registry=https://registry.npmjs.org",
    { cwd: dir, stdio: "inherit" },
  );
}

// Recompile without suppression, preserving line numbers. Check each diagnostic, not just failure.
function verifyErrors(files) {
  const expected = [];
  for (const name of files) {
    const lines = read(join(dir, name)).split(/\r?\n/);
    lines.forEach((line, index) => {
      const match = line.match(/\/\/ @ts-expect-error (TS\d+(?:,TS\d+)*)/);
      if (!match) return;
      for (const code of match[1].split(",")) expected.push(`${name}:${index + 2} ${code}`);
      lines[index] = "";
    });
    write(name, lines.join("\n"));
  }
  const result = compiler("-p", "tsconfig.json");
  for (const name of files) copy(name);
  const found = Array.from(
    result.text.matchAll(/([\w.-]+\.ts)\((\d+),\d+\): error (TS\d+)/g),
    ([, file, line, code]) => `${file}:${line} ${code}`,
  );
  if (process.argv.includes("--verbose")) console.log(result.text);
  assert.ok(expected.length && result.code !== 0);
  assert.deepEqual(found.sort(), expected.sort(), result.text);
  console.log(`Verified ${expected.length} diagnostic locations and codes`);
}

try {
  const deps = { "@types/bun": "1.5.0" };
  for (const name of ["core", "http"]) {
    const folder = join(root, "packages", name);
    const pkg = manifest(folder);
    if (registry) deps[pkg.name] = "0.0.4";
    else {
      assert.ok(existsSync(join(folder, pkg.types)), "Run bun run build first");
      const archive = run("bun", ["pm", "pack", "--destination", dir, "--quiet"], folder)
        .split(/\r?\n/)
        .at(-1);
      deps[pkg.name] = `file:./${archive.split(/[\\/]/).at(-1)}`;
    }
  }
  console.log(
    registry ? "npm registry" : "local tarballs",
    deps,
    run(process.execPath, [tsc, "--version"]),
  );
  install(deps);
  const http = join(dir, "node_modules/@sunxjs/http");
  const packed = manifest(http);
  assert.equal(
    packed.dependencies["@sunxjs/core"],
    manifest(join(dir, "node_modules/@sunxjs/core")).version,
  );
  assert.ok(!existsSync(join(http, "node_modules/@sunxjs/core")));
  assert.ok(!existsSync(join(dir, "node_modules/@sinclair/typebox")));
  for (const entry of Object.values(packed.exports)) {
    for (const path of [entry.types, entry.default]) assert.ok(existsSync(join(http, path)), path);
  }
  const dist = join(http, "dist");
  const declarations = readdirSync(dist, { recursive: true }).filter((p) => p.endsWith(".d.ts"));
  const different = declarations.filter((p) => {
    const local = join(root, "packages/http/dist", p);
    return !existsSync(local) || !readFileSync(local).equals(readFileSync(join(dist, p)));
  });
  console.log(
    `HTTP ${packed.version}, ${declarations.length} declarations; differing from local:`,
    different,
  );
  copy("tsconfig.json");
  copy("exports.ts");
  check("Root without validators");
  console.log(
    run("bun", [
      "-e",
      'import * as h from "@sunxjs/http"; console.log("Root JS exports:",Object.keys(h).length); if(typeof h.defineController!=="function")throw Error("missing controller");',
    ]),
  );
  install({ ...deps, zod: "4.6.7", "@sinclair/typebox": "0.34.52" });
  if (process.argv.includes("--perf")) {
    const { measure } = await import("./perf.mjs");
    measure({ dir, write, compiler, registry });
  } else {
    const files = ["exports.ts", "contracts.ts", "middleware.ts", "regressions.ts", "runtime.ts"];
    for (const file of files) copy(file);
    check("Bundler contracts");
    check("NodeNext ESM contracts", "--module", "NodeNext", "--moduleResolution", "NodeNext");
    verifyErrors(files);
    console.log(run("bun", ["runtime.ts"]));
    if (process.argv.includes("--gaps")) {
      copy("gaps.ts");
      write("gaps.json", JSON.stringify({ extends: "./tsconfig.json", exclude: [] }));
      const gaps = compiler("-p", "gaps.json");
      console.log(gaps.text);
      const missed = gaps.text.match(/error TS2578:/g)?.length ?? 0;
      console.log(`${missed} unused expectations; raw tsc exit: ${gaps.code}`);
      process.exitCode = gaps.code ?? 1;
    }
  }
} finally {
  rmSync(dir, { recursive: true, force: true, maxRetries: 3 });
}
