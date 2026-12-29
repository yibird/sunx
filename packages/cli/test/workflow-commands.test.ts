import { expect, test } from "bun:test";
import { mkdtempSync, mkdirSync, realpathSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { runCli, type CliIo } from "../index.ts";
import { resolvePackageFromProjectOrCli } from "../src/commands/routes.ts";

function makeIo(cwd: string) {
  const out: string[] = [];
  const err: string[] = [];
  const io: CliIo = {
    cwd,
    env: { NO_COLOR: "1" },
    stdout: (line) => out.push(line),
    stderr: (line) => err.push(line),
  };
  return { io, out, err };
}

test("sunx add supports --list, --dry-run, multiple features, idempotency, and unknown feature error", async () => {
  const dir = mkdtempSync(join(tmpdir(), "sunx-cli-add-"));
  try {
    mkdirSync(join(dir, "src"), { recursive: true });
    await Bun.write(join(dir, "package.json"), JSON.stringify({ name: "demo", type: "module" }));
    const appModPath = join(dir, "src", "app.module.ts");
    const original = `import { defineModule } from "@sunxjs/core";\nimport { HttpModule } from "@sunxjs/http";\n\nexport const AppModule = defineModule({\n  name: "App",\n  imports: [HttpModule.forRoot()],\n});\n`;
    await Bun.write(appModPath, original);

    const listRun = makeIo(dir);
    expect(await runCli(["add", "--list"], listRun.io)).toBe(0);
    expect(listRun.out.join("\n")).toContain("@sunxjs/mcp");
    expect(listRun.out.join("\n")).toContain("@sunxjs/devtools");

    const badRun = makeIo(dir);
    expect(await runCli(["add", "nonexistent-feature"], badRun.io)).toBe(1);
    expect(badRun.err.join("\n")).toContain("Available:");

    const dryRun = makeIo(dir);
    expect(await runCli(["add", "cors", "openapi", "--dry-run"], dryRun.io)).toBe(0);
    expect(dryRun.out.join("\n")).toContain("@sunxjs/http-cors");
    expect(dryRun.out.join("\n")).toContain("OpenApiModule");
    expect(await Bun.file(appModPath).text()).toBe(original);

    const multiRun = makeIo(dir);
    expect(
      await runCli(
        ["add", "cors", "helmet", "openapi", "devtools", "mcp", "--skip-install"],
        multiRun.io,
      ),
    ).toBe(0);
    const updated = await Bun.file(appModPath).text();
    expect(updated).toContain('import { McpModule } from "@sunxjs/mcp";');
    expect(updated).toContain('import { DevToolsModule } from "@sunxjs/devtools";');
    expect(updated).toContain('import { OpenApiModule } from "@sunxjs/openapi";');

    // Re-running add mcp --skip-install must be idempotent (no duplicate import line)
    const idemRun = makeIo(dir);
    expect(await runCli(["add", "mcp", "--skip-install"], idemRun.io)).toBe(0);
    const afterIdem = await Bun.file(appModPath).text();
    expect(afterIdem.split('"@sunxjs/mcp"').length - 1).toBe(1);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("sunx doctor detects version skew, missing preload, and missing tsconfig strict", async () => {
  const dir = mkdtempSync(join(tmpdir(), "sunx-cli-doctor-"));
  try {
    mkdirSync(join(dir, "src"), { recursive: true });
    await Bun.write(
      join(dir, "package.json"),
      JSON.stringify({
        name: "demo",
        dependencies: { "@sunxjs/core": "0.0.4", "@sunxjs/http": "0.0.3" },
      }),
    );
    await Bun.write(join(dir, "sunx.json"), JSON.stringify({ transform: true }));
    await Bun.write(
      join(dir, "tsconfig.json"),
      JSON.stringify({ compilerOptions: { strict: false } }),
    );
    await Bun.write(join(dir, "src", "main.ts"), "export {};\n");

    const { io, out } = makeIo(dir);
    expect(await runCli(["doctor", "--json"], io)).toBe(0);
    const report = JSON.parse(out.join("\n")) as {
      ok: boolean;
      checks: { name: string; status: string }[];
    };
    expect(report.ok).toBe(true);
    expect(report.checks.find((c) => c.name === "bun-version")?.status).toBe("pass");
    expect(report.checks.find((c) => c.name === "version-alignment")?.status).toBe("warn");
    expect(report.checks.find((c) => c.name === "transform-preload")?.status).toBe("warn");
    expect(report.checks.find((c) => c.name === "tsconfig-strict")?.status).toBe("warn");
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("sunx routes and sunx graph support ASCII, Mermaid, DOT, JSON, WS gateways, and custom --export", async () => {
  const dir = mkdtempSync(join(tmpdir(), "sunx-cli-inspect-"));
  const coreEntry = resolve(import.meta.dir, "../../core/dist/index.js").replaceAll("\\", "/");
  const httpEntry = resolve(import.meta.dir, "../../http/dist/index.js").replaceAll("\\", "/");
  try {
    mkdirSync(join(dir, "src"), { recursive: true });
    await Bun.write(
      join(dir, "package.json"),
      JSON.stringify({ name: "inspect-demo", type: "module" }),
    );
    await Bun.write(
      join(dir, "src", "app.module.ts"),
      `import { defineModule } from "${coreEntry}";
import { defineController, HttpModule, OnMessage, WebSocket } from "${httpEntry}";

const DemoCtrl = defineController({ name: "DemoCtrl", path: "/demo" }, (r) => {
  r.get("/ping", { static: true }, () => ({ ok: true }));
  r.get("/hi", () => "hello");
});

@WebSocket("/ws")
class WsGw {
  static inject = [];
  @OnMessage()
  onMessage() {}
}

export const CustomRoot = defineModule({
  name: "InspectApp",
  imports: [HttpModule.forRoot({ logRoutes: false, banner: false, session: false })],
  providers: [DemoCtrl, WsGw],
});
export const AppModule = CustomRoot;
`,
    );

    // JSON routes + WS gateway
    const routesRun = makeIo(dir);
    expect(await runCli(["routes", "--json"], routesRun.io)).toBe(0);
    const routesJson = JSON.parse(routesRun.out.join("\n")) as {
      routes: { path: string; tier: string }[];
      gateways: string[];
    };
    expect(routesJson.routes.find((r) => r.path === "/demo/ping")?.tier).toBe("static");
    expect(routesJson.routes.find((r) => r.path === "/demo/hi")?.tier).toBe("tier1");
    expect(routesJson.gateways).toContain("/ws");

    // Default ASCII table includes WS row
    const asciiRoutes = makeIo(dir);
    expect(
      await runCli(
        ["routes", "--entry", "src/app.module.ts", "--export", "CustomRoot"],
        asciiRoutes.io,
      ),
    ).toBe(0);
    expect(asciiRoutes.out.join("\n")).toContain("/demo/ping");
    expect(asciiRoutes.out.join("\n")).toContain("WS");

    // Graph formats
    const mermaidRun = makeIo(dir);
    expect(await runCli(["graph", "--mermaid"], mermaidRun.io)).toBe(0);
    expect(mermaidRun.out.join("\n")).toContain("graph TD");

    const dotRun = makeIo(dir);
    expect(await runCli(["graph", "--dot"], dotRun.io)).toBe(0);
    expect(dotRun.out.join("\n")).toContain("digraph SunxGraph");

    const jsonGraph = makeIo(dir);
    expect(await runCli(["graph", "--json"], jsonGraph.io)).toBe(0);
    expect(
      (JSON.parse(jsonGraph.out.join("\n")) as { modules: unknown[] }).modules.length,
    ).toBeGreaterThan(0);

    const asciiGraph = makeIo(dir);
    expect(await runCli(["graph"], asciiGraph.io)).toBe(0);
    expect(asciiGraph.out.join("\n")).toContain("InspectApp");

    // Missing entry error
    const missingRun = makeIo(dir);
    expect(await runCli(["routes", "--entry", "src/does-not-exist.ts"], missingRun.io)).toBe(1);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("routes --json and graph --json silence noisy app stdout and auto-register @sunxjs/transform without --preload", async () => {
  const dir = mkdtempSync(join(tmpdir(), "sunx-cli-clean-json-"));
  const coreEntry = resolve(import.meta.dir, "../../core/dist/index.js").replaceAll("\\", "/");
  const httpEntry = resolve(import.meta.dir, "../../http/dist/index.js").replaceAll("\\", "/");
  const cliBin = resolve(import.meta.dir, "../src/cli.ts");
  try {
    mkdirSync(join(dir, "src"), { recursive: true });
    await Bun.write(
      join(dir, "package.json"),
      JSON.stringify({ name: "noisy-demo", type: "module" }),
    );
    await Bun.write(
      join(dir, "src", "app.module.ts"),
      `import { Injectable, Module } from "${coreEntry}";
import { Controller, Get, HttpModule } from "${httpEntry}";

@Injectable()
class GreetingService {
  onModuleInit() {
    process.stdout.write("NOISY_INIT_STDOUT\\n");
    console.log("NOISY_CONSOLE_LOG");
  }
  onModuleDestroy() {
    process.stdout.write("NOISY_DESTROY_STDOUT\\n");
  }
  greet() {
    return "hi";
  }
}

@Injectable()
@Controller("/greet")
class GreetingController {
  constructor(private readonly svc: GreetingService) {}
  @Get("/")
  index() {
    return { message: this.svc.greet() };
  }
}

@Module({
  imports: [HttpModule.forRoot({ logRoutes: true, banner: false, session: false })],
  providers: [GreetingService, GreetingController],
})
export class AppModule {}
`,
    );

    // Run CLI in a fresh bun subprocess WITHOUT --preload @sunxjs/transform/preload
    const routesProc = Bun.spawnSync(["bun", cliBin, "routes", "--json"], { cwd: dir });
    const routesOut = routesProc.stdout.toString();
    expect(routesProc.exitCode).toBe(0);
    expect(routesOut).not.toContain("NOISY_");
    const parsedRoutes = JSON.parse(routesOut) as { routes: Array<{ path: string }> };
    expect(parsedRoutes.routes.some((r) => r.path === "/greet")).toBe(true);

    const graphProc = Bun.spawnSync(["bun", cliBin, "graph", "--format", "json"], { cwd: dir });
    const graphOut = graphProc.stdout.toString();
    expect(graphProc.exitCode).toBe(0);
    expect(graphOut).not.toContain("NOISY_");
    const parsedGraph = JSON.parse(graphOut) as {
      modules: Array<{ name: string }>;
      edges: Array<{ from: string; to: string }>;
    };
    expect(parsedGraph.modules.some((m) => m.name === "AppModule")).toBe(true);
    expect(
      parsedGraph.edges.some(
        (e) => e.from.includes("GreetingController") && e.to.includes("GreetingService"),
      ),
    ).toBe(true);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("resolvePackageFromProjectOrCli prefers project and ancestor node_modules over CLI fallback", async () => {
  const dir = mkdtempSync(join(tmpdir(), "sunx-cli-resolve-precedence-"));
  try {
    const ancestorCoreDir = join(dir, "node_modules", "@sunxjs", "core");
    const nestedAppDir = join(dir, "apps", "api");
    const projectHttpDir = join(nestedAppDir, "node_modules", "@sunxjs", "http");

    mkdirSync(ancestorCoreDir, { recursive: true });
    mkdirSync(projectHttpDir, { recursive: true });

    await Bun.write(
      join(dir, "package.json"),
      JSON.stringify({ name: "monorepo-root", private: true, type: "module" }),
    );
    await Bun.write(
      join(ancestorCoreDir, "package.json"),
      JSON.stringify({ name: "@sunxjs/core", version: "0.0.0-ancestor", main: "./index.js" }),
    );
    const ancestorCoreEntry = join(ancestorCoreDir, "index.js");
    await Bun.write(ancestorCoreEntry, 'export const source = "ancestor";\n');

    await Bun.write(
      join(nestedAppDir, "package.json"),
      JSON.stringify({ name: "nested-api", type: "module" }),
    );
    await Bun.write(
      join(projectHttpDir, "package.json"),
      JSON.stringify({ name: "@sunxjs/http", version: "0.0.0-project", main: "./index.js" }),
    );
    const projectHttpEntry = join(projectHttpDir, "index.js");
    await Bun.write(projectHttpEntry, 'export const source = "project";\n');

    // Direct project node_modules takes precedence over CLI fallback
    const resolvedHttp = resolvePackageFromProjectOrCli("@sunxjs/http", nestedAppDir);
    expect(resolvedHttp).toBeDefined();
    expect(realpathSync(fileURLToPath(resolvedHttp!))).toBe(realpathSync(projectHttpEntry));

    // Ancestor node_modules takes precedence over CLI fallback
    const resolvedCore = resolvePackageFromProjectOrCli("@sunxjs/core", nestedAppDir);
    expect(resolvedCore).toBeDefined();
    expect(realpathSync(fileURLToPath(resolvedCore!))).toBe(realpathSync(ancestorCoreEntry));

    // Package absent from project and ancestor node_modules falls back to CLI's own copy (never global cache)
    const resolvedTransform = resolvePackageFromProjectOrCli("@sunxjs/transform", nestedAppDir);
    const expectedCliTransform = resolve(import.meta.dir, "../../transform/dist/index.js");
    expect(resolvedTransform).toBeDefined();
    expect(realpathSync(fileURLToPath(resolvedTransform!))).toBe(
      realpathSync(expectedCliTransform),
    );

    // When neither project nor CLI dir has real node_modules for a package, return undefined (never Bun global cache)
    const isolatedCliDir = join(dir, "isolated-cli");
    mkdirSync(isolatedCliDir, { recursive: true });
    expect(resolvePackageFromProjectOrCli("@sunxjs/transform", nestedAppDir, isolatedCliDir)).toBe(
      undefined,
    );
    expect(resolvePackageFromProjectOrCli("@sunxjs/http", dir, isolatedCliDir)).toBe(undefined);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});
