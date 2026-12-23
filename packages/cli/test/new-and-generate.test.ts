import { expect, test } from "bun:test";
import { existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
  CliScaffoldError,
  createProcessIo,
  generateSchematic,
  registerInAppModule,
  runCli,
  scaffoldProject,
} from "../index.ts";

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

test("sunx new supports dry-run, scoped names, templates, --transform, --skip-tests, and rejects non-empty targets", async () => {
  const root = mkdtempSync(join(tmpdir(), "sunx-cli-new-"));
  try {
    // dry-run writes nothing
    const dry = captureIo(root);
    expect(await runCli(["new", "preview-app", "-d"], dry.io)).toBe(0);
    expect(dry.stdout.join("\n")).toContain("[dry-run]");
    expect(existsSync(join(root, "preview-app"))).toBe(false);

    // scoped package writes to ./shop with @acme/shop name
    const scoped = captureIo(root);
    const scopedRes = await scaffoldProject(
      {
        name: "@acme/shop",
        skipInstall: true,
        skipGit: true,
        transform: true,
      },
      scoped.io,
    );
    expect(scopedRes.targetDir).toBe(join(root, "shop"));
    const pkg = JSON.parse(readFileSync(join(root, "shop", "package.json"), "utf8")) as {
      name: string;
      devDependencies: Record<string, string>;
    };
    expect(pkg.name).toBe("@acme/shop");
    expect(pkg.devDependencies["@sunxjs/transform"]).toBeDefined();
    expect(readFileSync(join(root, "shop", "bunfig.toml"), "utf8")).toContain(
      "@sunxjs/transform/preload",
    );
    expect(
      readFileSync(join(root, "shop", "src/features/greetings/service.ts"), "utf8"),
    ).not.toContain("@Injectable");

    // non-empty directory rejected
    await expect(
      scaffoldProject({ name: "shop", skipInstall: true, skipGit: true }, scoped.io),
    ).rejects.toBeInstanceOf(CliScaffoldError);

    // minimal + --skip-tests omits zod, logger, and test/
    const min = captureIo(root);
    expect(await runCli(["new", "tiny-api", "--template", "minimal", "-sgt"], min.io)).toBe(0);
    const minPkg = JSON.parse(readFileSync(join(root, "tiny-api", "package.json"), "utf8")) as {
      dependencies: Record<string, string>;
    };
    expect(minPkg.dependencies.zod).toBeUndefined();
    expect(minPkg.dependencies["@sunxjs/logger"]).toBeUndefined();
    expect(existsSync(join(root, "tiny-api", "test"))).toBe(false);
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test("sunx generate creates Feature-First resource, registers in app.module.ts, supports dry-run/skip-import, and refuses overwrites", async () => {
  const root = mkdtempSync(join(tmpdir(), "sunx-cli-gen-"));
  try {
    const setupIo = captureIo(root);
    await scaffoldProject({ name: "demo", skipInstall: true, skipGit: true }, setupIo.io);
    const appDir = join(root, "demo");

    // dry-run mutates nothing
    const dry = captureIo(appDir);
    expect(await runCli(["g", "res", "orders", "--dry-run"], dry.io)).toBe(0);
    expect(existsSync(join(appDir, "src/features/orders"))).toBe(false);
    expect(readFileSync(join(appDir, "src/app.module.ts"), "utf8")).not.toContain("OrdersModule");

    // real generate registers OrdersModule in src/app.module.ts
    const gen = captureIo(appDir);
    const res = await generateSchematic({ schematic: "resource", name: "orders" }, gen.io);
    expect(res.registeredIn).toBe("src/app.module.ts");
    for (const file of [
      "src/features/orders/schemas.ts",
      "src/features/orders/repository.ts",
      "src/features/orders/service.ts",
      "src/features/orders/controller.ts",
      "src/features/orders/module.ts",
      "test/orders.e2e.test.ts",
    ]) {
      expect(existsSync(join(appDir, file))).toBe(true);
    }
    const appModule = readFileSync(join(appDir, "src/app.module.ts"), "utf8");
    expect(appModule).toContain('import { OrdersModule } from "./features/orders/module.ts";');
    expect(appModule).toContain("OrdersModule");

    // duplicate run refuses to overwrite
    await expect(
      generateSchematic({ schematic: "resource", name: "orders" }, gen.io),
    ).rejects.toBeInstanceOf(CliScaffoldError);

    // --skip-import leaves app.module.ts untouched
    const beforeMod = readFileSync(join(appDir, "src/app.module.ts"), "utf8");
    expect(await runCli(["g", "module", "billing", "--skip-import"], captureIo(appDir).io)).toBe(0);
    expect(existsSync(join(appDir, "src/features/billing/module.ts"))).toBe(true);
    expect(readFileSync(join(appDir, "src/app.module.ts"), "utf8")).toBe(beforeMod);
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test("registerInAppModule handles multiline arrays and declines ambiguous spread syntax", () => {
  const multiline = [
    'import { defineModule } from "@sunxjs/core";',
    'import { AM } from "./a.ts";',
    "",
    "export const Root = defineModule({",
    "  imports: [",
    "    AM,",
    "  ],",
    "});",
    "",
  ].join("\n");
  const updated = registerInAppModule(multiline, "BM", "./b.ts");
  expect(updated).toContain('import { BM } from "./b.ts";');
  expect(updated).toContain("    BM,");

  const withSpread = "export const Root = defineModule({ imports: [...base] });";
  expect(registerInAppModule(withSpread, "BM", "./b.ts")).toBeUndefined();

  // Handles multiline import blocks, @Module decorators, nested arrays, comments with brackets, and inline trailing comments
  const decorated = [
    "import {",
    "  Module,",
    '} from "@sunxjs/core";',
    'import { HttpModule } from "@sunxjs/http"; // http import',
    'const sample = "imports: []";',
    "",
    "@Module({",
    "  imports: [",
    "    HttpModule.forRoot({",
    "      controllers: [/* ] */ AppController], // nested ]",
    "    }) // inline comment without comma",
    "  ],",
    "})",
    "export class AppModule {}",
    "",
  ].join("\n");
  const updatedDecorated = registerInAppModule(decorated, "OrdersModule", "./orders/module.ts");
  expect(updatedDecorated).toBeDefined();
  expect(updatedDecorated).toContain(
    'import { HttpModule } from "@sunxjs/http"; // http import\nimport { OrdersModule } from "./orders/module.ts";',
  );
  expect(updatedDecorated).toContain(
    "    }) // inline comment without comma".replace("})", "}),") + "\n    OrdersModule,\n  ],",
  );
  expect(updatedDecorated).toContain('const sample = "imports: []";');

  // Comment containing the module name must not falsely block registration
  const withComment = [
    'import { defineModule } from "@sunxjs/core";',
    "// TODO: add OrdersModule later",
    "export const Root = defineModule({ imports: [] });",
  ].join("\n");
  expect(registerInAppModule(withComment, "OrdersModule", "./orders/module.ts")).toContain(
    "imports: [OrdersModule]",
  );

  // Nested imports: [...] inside a child call must not confuse the root module scanner
  const nested = [
    'import { defineModule } from "@sunxjs/core";',
    "export const Root = defineModule({",
    "  providers: [factory({ imports: [Fake] })],",
    "  imports: [RealA],",
    "});",
  ].join("\n");
  const updatedNested = registerInAppModule(nested, "RealB", "./real-b.ts");
  expect(updatedNested).toContain("imports: [Fake]");
  expect(updatedNested).toContain("imports: [RealA, RealB]");

  const tempDir = mkdtempSync(join(tmpdir(), "sunx-cli-reg-"));
  try {
    writeFileSync(join(tempDir, "dummy.txt"), "ok", "utf8");
  } finally {
    rmSync(tempDir, { recursive: true, force: true });
  }
});

test("generate resource respects globalPrefix from sunx.config.ts", async () => {
  const root = mkdtempSync(join(tmpdir(), "sunx-cli-prefix-"));
  try {
    const setupIo = captureIo(root);
    await scaffoldProject({ name: "prefixed", skipInstall: true, skipGit: true }, setupIo.io);
    const appDir = join(root, "prefixed");
    rmSync(join(appDir, "sunx.config.ts"));
    writeFileSync(join(appDir, "sunx.json"), JSON.stringify({ globalPrefix: "/api/v2/" }), "utf8");
    await generateSchematic({ schematic: "resource", name: "invoices" }, captureIo(appDir).io);
    const testContent = readFileSync(join(appDir, "test/invoices.e2e.test.ts"), "utf8");
    expect(testContent).toContain("/api/v2/invoices");
    expect(testContent).not.toContain("/api/v1/invoices");

    writeFileSync(join(appDir, "sunx.json"), JSON.stringify({ globalPrefix: "" }), "utf8");
    await generateSchematic({ schematic: "resource", name: "healths" }, captureIo(appDir).io);
    const unprefixed = readFileSync(join(appDir, "test/healths.e2e.test.ts"), "utf8");
    expect(unprefixed).toContain('url: "/healths"');
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});
