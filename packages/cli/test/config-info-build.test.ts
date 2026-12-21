import { expect, test } from "bun:test";
import {
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  rmSync,
  utimesSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
  buildProject,
  CliConfigError,
  CliUsageError,
  collectEnvironmentInfo,
  createProcessIo,
  loadCliConfig,
  runCli,
  startProject,
} from "../index.ts";
import { hasTransformPreload } from "../src/commands/start.ts";

function captureIo(cwd: string) {
  const stdout: string[] = [];
  const stderr: string[] = [];
  const io = createProcessIo({
    cwd,
    env: { NO_COLOR: "1" },
    stdout: (line) => stdout.push(line),
    stderr: (line) => stderr.push(line),
  });
  return { io, stdout, stderr };
}

test("loadCliConfig loads sunx.config.ts importing @sunxjs/cli without node_modules", async () => {
  const root = mkdtempSync(join(tmpdir(), "sunx-cli-cfg-"));
  try {
    writeFileSync(
      join(root, "sunx.config.ts"),
      [
        'import { defineConfig } from "@sunxjs/cli";',
        "export default defineConfig({",
        '  sourceRoot: "app",',
        '  entryFile: "server",',
        "  transform: true,",
        "});",
        "",
      ].join("\n"),
      "utf8",
    );
    const resolved = await loadCliConfig(root);
    expect(resolved.configPath).toBe(join(root, "sunx.config.ts"));
    expect(resolved.config.sourceRoot).toBe("app");
    expect(resolved.config.entryFile).toBe("server");
    expect(resolved.config.transform).toBe(true);

    await expect(loadCliConfig(root, "missing.config.ts")).rejects.toBeInstanceOf(CliConfigError);

    // Modifying sunx.config.ts busts the dynamic import cache via mtimeMs
    writeFileSync(
      join(root, "sunx.config.ts"),
      [
        'import { defineConfig } from "@sunxjs/cli";',
        "export default defineConfig({",
        '  sourceRoot: "src2",',
        '  entryFile: "index",',
        '  globalPrefix: "/api/v2",',
        "  transform: false,",
        "});",
        "",
      ].join("\n"),
      "utf8",
    );
    const future = new Date(Date.now() + 5_000);
    utimesSync(join(root, "sunx.config.ts"), future, future);
    const reloaded = await loadCliConfig(root);
    expect(reloaded.config.sourceRoot).toBe("src2");
    expect(reloaded.config.globalPrefix).toBe("/api/v2");
    expect(reloaded.config.transform).toBe(false);
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test("hasTransformPreload checks only top-level bunfig preload entries", () => {
  const root = mkdtempSync(join(tmpdir(), "sunx-cli-bunfig-"));
  try {
    expect(hasTransformPreload(root)).toBe(false);

    writeFileSync(
      join(root, "bunfig.toml"),
      '[test]\npreload = ["@sunxjs/transform/preload"]\n',
      "utf8",
    );
    expect(hasTransformPreload(root)).toBe(false);

    writeFileSync(
      join(root, "bunfig.toml"),
      'preload = [\n  "@sunxjs/transform/preload",\n]\n',
      "utf8",
    );
    expect(hasTransformPreload(root)).toBe(true);
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test("buildProject supports --sourcemap <mode>, --no-* flags, guards asset traversal, and skips overlapping outdir", async () => {
  const root = mkdtempSync(join(tmpdir(), "sunx-cli-build-"));
  try {
    writeFileSync(join(root, "package.json"), JSON.stringify({ name: "demo" }), "utf8");
    mkdirSync(join(root, "src"), { recursive: true });
    mkdirSync(join(root, "public"), { recursive: true });
    writeFileSync(join(root, "src", "main.ts"), "export const ok = 1;\n", "utf8");
    writeFileSync(join(root, "public", "robots.txt"), "User-agent: *\n", "utf8");
    writeFileSync(
      join(root, "sunx.json"),
      JSON.stringify({
        build: {
          minify: true,
          compile: true,
          bytecode: true,
          assets: ["public", "."],
        },
      }),
      "utf8",
    );

    const io = captureIo(root);
    const code = await runCli(
      ["build", "--sourcemap", "inline", "--no-minify", "--no-compile", "--no-bytecode"],
      io.io,
    );
    expect(code).toBe(0);
    expect(existsSync(join(root, "dist", "main.js"))).toBe(true);
    expect(existsSync(join(root, "dist", "public", "robots.txt"))).toBe(true);
    expect(existsSync(join(root, "dist", "dist"))).toBe(false);
    expect(readFileSync(join(root, "dist", "main.js"), "utf8")).toContain(
      "sourceMappingURL=data:application/json",
    );

    // Asset traversal outside project root must be rejected
    writeFileSync(
      join(root, "sunx.json"),
      JSON.stringify({ build: { assets: ["../outside-secret"] } }),
      "utf8",
    );
    await expect(buildProject({}, io.io)).rejects.toBeInstanceOf(CliConfigError);
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test("sunx info prints OS, Bun, and CLI versions", async () => {
  const root = mkdtempSync(join(tmpdir(), "sunx-cli-info-"));
  try {
    const info = await collectEnvironmentInfo(root);
    expect(info.bunVersion).toBe(Bun.version);

    const io = captureIo(root);
    expect(await runCli(["info"], io.io)).toBe(0);
    const out = io.stdout.join("\n");
    expect(out).toContain("Sunx Environment");
    expect(out).toContain(Bun.version);
    expect(out).toContain("@sunxjs/cli:");
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test("startProject rejects conflicting --watch + --hot and missing --env-file", async () => {
  const root = mkdtempSync(join(tmpdir(), "sunx-cli-start-"));
  try {
    writeFileSync(join(root, "package.json"), JSON.stringify({ name: "demo" }), "utf8");
    const { mkdirSync } = await import("node:fs");
    mkdirSync(join(root, "src"), { recursive: true });
    writeFileSync(join(root, "src", "main.ts"), "export {};\n", "utf8");

    const io = captureIo(root);
    await expect(startProject({ watch: true, hot: true }, io.io)).rejects.toBeInstanceOf(
      CliUsageError,
    );
    await expect(startProject({ envFiles: [".env.does-not-exist"] }, io.io)).rejects.toBeInstanceOf(
      CliConfigError,
    );
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test("sunx build supports Bun 1.5 --aot and --trim flags, validates flag combinations, and compiles a runnable AOT binary", async () => {
  const root = mkdtempSync(join(tmpdir(), "sunx-cli-aot-"));
  try {
    writeFileSync(join(root, "package.json"), JSON.stringify({ name: "aot-demo" }), "utf8");
    mkdirSync(join(root, "src"), { recursive: true });
    writeFileSync(
      join(root, "src", "main.ts"),
      'export const unusedValue = 42;\nconsole.log("SUNX_AOT_OK");\n',
      "utf8",
    );

    const io = captureIo(root);

    // Invalid config types
    writeFileSync(join(root, "sunx.json"), JSON.stringify({ build: { aot: "yes" } }), "utf8");
    await expect(loadCliConfig(root)).rejects.toBeInstanceOf(CliConfigError);
    writeFileSync(join(root, "sunx.json"), JSON.stringify({ build: { trim: 1 } }), "utf8");
    await expect(loadCliConfig(root)).rejects.toBeInstanceOf(CliConfigError);
    rmSync(join(root, "sunx.json"), { force: true });

    // Invalid CLI flag combinations
    await expect(buildProject({ aot: true, bytecode: true }, io.io)).rejects.toBeInstanceOf(
      CliUsageError,
    );
    await expect(buildProject({ aot: true, compile: false }, io.io)).rejects.toBeInstanceOf(
      CliUsageError,
    );
    await expect(buildProject({ trim: true }, io.io)).rejects.toBeInstanceOf(CliUsageError);

    // Real Bun 1.5 AOT + Trim binary compilation via CLI
    const code = await runCli(["build", "--aot", "--trim"], io.io);
    expect(code).toBe(0);
    const outText = io.stdout.join("\n");
    expect(outText).toContain("Compiled AOT executable:");

    const exeName = process.platform === "win32" ? "aot-demo.exe" : "aot-demo";
    const exePath = join(root, "dist", exeName);
    expect(existsSync(exePath)).toBe(true);

    const proc = Bun.spawn([exePath], { cwd: root, stdout: "pipe", stderr: "pipe" });
    const [stdout, stderr, exitCode] = await Promise.all([
      new Response(proc.stdout).text(),
      new Response(proc.stderr).text(),
      proc.exited,
    ]);
    expect(exitCode, stderr).toBe(0);
    expect(stdout.trim()).toBe("SUNX_AOT_OK");
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});
