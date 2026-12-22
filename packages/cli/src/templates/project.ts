import { DEFAULT_BUN_TYPES_RANGE, DEFAULT_SUNX_RANGE, DEFAULT_ZOD_RANGE } from "../version.ts";

export type ProjectTemplate = "standard" | "minimal";

export interface GeneratedFile {
  readonly path: string;
  readonly content: string;
}

export interface ProjectTemplateOptions {
  readonly packageName: string;
  readonly template: ProjectTemplate;
  readonly transform: boolean;
  readonly includeTests: boolean;
  readonly packageManager: "bun" | "pnpm" | "npm" | "yarn";
}

function renderPackageJson(options: ProjectTemplateOptions): string {
  const isStandard = options.template === "standard";
  const dependencies: Record<string, string> = {
    "@sunxjs/core": DEFAULT_SUNX_RANGE,
    "@sunxjs/http": DEFAULT_SUNX_RANGE,
  };
  if (isStandard) {
    dependencies["@sunxjs/http-cors"] = DEFAULT_SUNX_RANGE;
    dependencies["@sunxjs/http-health"] = DEFAULT_SUNX_RANGE;
    dependencies["@sunxjs/http-helmet"] = DEFAULT_SUNX_RANGE;
    dependencies["@sunxjs/logger"] = DEFAULT_SUNX_RANGE;
    dependencies.zod = DEFAULT_ZOD_RANGE;
  }

  const devDependencies: Record<string, string> = {
    "@sunxjs/cli": DEFAULT_SUNX_RANGE,
    "@types/bun": DEFAULT_BUN_TYPES_RANGE,
  };
  if (options.transform) {
    devDependencies["@sunxjs/transform"] = DEFAULT_SUNX_RANGE;
  }

  const pkg = {
    name: options.packageName,
    version: "0.1.0",
    private: true,
    type: "module",
    engines: {
      bun: ">=1.5.0",
    },
    scripts: {
      start: "sunx start",
      dev: "sunx start --watch",
      debug: "sunx start --watch --debug",
      build: "sunx build",
      "build:compile": "sunx build --compile --minify --bytecode",
      "start:prod": "bun dist/main.js",
      fmt: "bun fmt",
      lint: "bun lint --max-warnings 0",
      typecheck: "bun check",
      test: "bun test",
    },
    dependencies,
    devDependencies,
  };
  return `${JSON.stringify(pkg, null, 2)}\n`;
}

function renderTsconfig(): string {
  return [
    "{",
    '  "compilerOptions": {',
    '    "lib": ["ESNext"],',
    '    "target": "ESNext",',
    '    "module": "Preserve",',
    '    "moduleDetection": "force",',
    '    "types": ["bun"],',
    '    "moduleResolution": "bundler",',
    '    "allowImportingTsExtensions": true,',
    '    "verbatimModuleSyntax": true,',
    '    "noEmit": true,',
    '    "strict": true,',
    '    "skipLibCheck": true,',
    '    "noFallthroughCasesInSwitch": true,',
    '    "noUncheckedIndexedAccess": true,',
    '    "noImplicitOverride": true',
    "  },",
    '  "include": ["src", "test", "sunx.config.ts"]',
    "}",
    "",
  ].join("\n");
}

function renderBunfig(transform: boolean): string {
  const lines: string[] = [];
  if (transform) {
    lines.push('preload = ["@sunxjs/transform/preload"]', "");
  }
  lines.push("[test]");
  if (transform) {
    lines.push('preload = ["@sunxjs/transform/preload"]');
  }
  lines.push("timeout = 10000", "");
  lines.push(
    "[fmt]",
    'ignorePatterns = ["**/node_modules/**", "**/dist/**", "bun.lock", "**/*.md"]',
    "printWidth = 100",
    "tabWidth = 2",
    "useTabs = false",
    "semi = true",
    "singleQuote = false",
    'trailingComma = "all"',
    'arrowParens = "always"',
    'endOfLine = "lf"',
    "",
    "[lint]",
    "typeAware = false",
    'ignorePatterns = ["**/node_modules/**", "**/dist/**", "bun.lock"]',
    "",
    "[lint.categories]",
    'correctness = "error"',
    "",
    "[lint.rules]",
    '"no-debugger" = "error"',
    '"no-var" = "error"',
    '"no-eval" = "error"',
    '"eqeqeq" = ["error", "smart"]',
    "",
  );
  return lines.join("\n");
}

function renderSunxConfig(transform: boolean): string {
  const lines = [
    'import { defineConfig } from "@sunxjs/cli";',
    "",
    "export default defineConfig({",
    '  sourceRoot: "src",',
    '  entryFile: "main",',
  ];
  if (transform) {
    lines.push("  transform: true,");
  }
  lines.push("  generate: {", "    flat: false,", "    spec: true,", "  },", "});", "");
  return lines.join("\n");
}

function renderGitignore(): string {
  return [
    "node_modules",
    "dist",
    "coverage",
    ".env",
    ".env.*",
    "!.env.example",
    "*.log",
    ".DS_Store",
    "",
  ].join("\n");
}

function renderReadme(options: ProjectTemplateOptions): string {
  const pm = options.packageManager;
  const run = pm === "npm" ? "npm run" : `${pm} run`;
  const testCmd = pm === "bun" ? "bun test" : `${run} test`;
  return [
    `# ${options.packageName}`,
    "",
    "Built with [Sunx](https://yibird.github.io/sunx/) on Bun.",
    "",
    "## Scripts",
    "",
    "```bash",
    `${run} dev            # Start with hot restart (bun --watch)`,
    `${run} start          # Start once`,
    `${testCmd}       # Run tests (zero-port app.inject())`,
    `${run} typecheck      # Type-check with bun check`,
    `${run} lint           # Lint with bun lint`,
    `${run} fmt            # Format with bun fmt`,
    `${run} build          # Bundle to dist/main.js`,
    `${run} build:compile  # Compile standalone executable`,
    "```",
    "",
    "## Generate Code",
    "",
    "```bash",
    "sunx generate resource orders",
    "sunx generate service billing",
    "sunx generate controller health",
    "```",
    "",
  ].join("\n");
}

function renderStandardGreetingFiles(transform: boolean): GeneratedFile[] {
  const schemas = [
    'import { defineRouteSchemas } from "@sunxjs/http";',
    'import { z } from "zod";',
    "",
    "export interface Greeting {",
    "  readonly id: string;",
    "  readonly message: string;",
    "  readonly createdAt: string;",
    "}",
    "",
    "export const createGreetingSchema = defineRouteSchemas({",
    '  path: "/",',
    "  body: z.object({",
    '    message: z.string().min(1, "message must not be empty"),',
    "  }),",
    "});",
    "",
    "export const findGreetingSchema = defineRouteSchemas({",
    '  path: "/:id",',
    "  params: z.object({",
    "    id: z.string().min(1),",
    "  }),",
    "});",
    "",
  ].join("\n");

  const repository = [
    'import type { Greeting } from "./schemas.ts";',
    "",
    "export class GreetingRepository {",
    "  private readonly store = new Map<string, Greeting>();",
    "",
    "  constructor() {",
    "    const seed: Greeting = {",
    '      id: "welcome",',
    '      message: "Hello from Sunx!",',
    "      createdAt: new Date().toISOString(),",
    "    };",
    "    this.store.set(seed.id, seed);",
    "  }",
    "",
    "  save(greeting: Greeting): Greeting {",
    "    this.store.set(greeting.id, greeting);",
    "    return greeting;",
    "  }",
    "",
    "  findAll(): Greeting[] {",
    "    return [...this.store.values()];",
    "  }",
    "",
    "  findById(id: string): Greeting | undefined {",
    "    return this.store.get(id);",
    "  }",
    "}",
    "",
  ].join("\n");

  const service = transform
    ? [
        'import { LOGGER, type Injected, type Logger } from "@sunxjs/core";',
        'import { NotFoundError } from "@sunxjs/http";',
        'import { GreetingRepository } from "./repository.ts";',
        'import type { Greeting } from "./schemas.ts";',
        "",
        "export class GreetingService {",
        "  private readonly logger: Logger;",
        "",
        "  constructor(",
        "    private readonly repo: GreetingRepository,",
        "    logger: Injected<typeof LOGGER>,",
        "  ) {",
        '    this.logger = logger.child({ component: "GreetingService" });',
        "  }",
        "",
        "  list(): Greeting[] {",
        "    return this.repo.findAll();",
        "  }",
        "",
        "  getById(id: string): Greeting {",
        "    const item = this.repo.findById(id);",
        "    if (!item) {",
        '      throw new NotFoundError(`Greeting "${id}" not found.`);',
        "    }",
        "    return item;",
        "  }",
        "",
        "  create(message: string): Greeting {",
        "    const item: Greeting = {",
        "      id: Bun.randomUUIDv7(),",
        "      message,",
        "      createdAt: new Date().toISOString(),",
        "    };",
        "    this.repo.save(item);",
        '    this.logger.info("Greeting created", { event: "greeting.created", id: item.id });',
        "    return item;",
        "  }",
        "}",
        "",
      ].join("\n")
    : [
        'import { Injectable, LOGGER, type Logger } from "@sunxjs/core";',
        'import { NotFoundError } from "@sunxjs/http";',
        'import { GreetingRepository } from "./repository.ts";',
        'import type { Greeting } from "./schemas.ts";',
        "",
        "@Injectable(GreetingRepository, LOGGER)",
        "export class GreetingService {",
        "  private readonly logger: Logger;",
        "",
        "  constructor(",
        "    private readonly repo: GreetingRepository,",
        "    logger: Logger,",
        "  ) {",
        '    this.logger = logger.child({ component: "GreetingService" });',
        "  }",
        "",
        "  list(): Greeting[] {",
        "    return this.repo.findAll();",
        "  }",
        "",
        "  getById(id: string): Greeting {",
        "    const item = this.repo.findById(id);",
        "    if (!item) {",
        '      throw new NotFoundError(`Greeting "${id}" not found.`);',
        "    }",
        "    return item;",
        "  }",
        "",
        "  create(message: string): Greeting {",
        "    const item: Greeting = {",
        "      id: Bun.randomUUIDv7(),",
        "      message,",
        "      createdAt: new Date().toISOString(),",
        "    };",
        "    this.repo.save(item);",
        '    this.logger.info("Greeting created", { event: "greeting.created", id: item.id });',
        "    return item;",
        "  }",
        "}",
        "",
      ].join("\n");

  const controller = [
    ...(transform ? [] : ['import { Injectable } from "@sunxjs/core";']),
    'import { Controller, Get, Post, type RouteContext } from "@sunxjs/http";',
    'import { createGreetingSchema, findGreetingSchema } from "./schemas.ts";',
    'import { GreetingService } from "./service.ts";',
    "",
    ...(transform ? [] : ["@Injectable(GreetingService)"]),
    '@Controller("/greetings")',
    "export class GreetingsController {",
    "  constructor(private readonly greetings: GreetingService) {}",
    "",
    '  @Get("/")',
    "  list() {",
    "    return { items: this.greetings.list() };",
    "  }",
    "",
    "  @Get(findGreetingSchema)",
    "  getOne(ctx: RouteContext<typeof findGreetingSchema>) {",
    "    return this.greetings.getById(ctx.params.id);",
    "  }",
    "",
    "  @Post(createGreetingSchema)",
    "  create(ctx: RouteContext<typeof createGreetingSchema>) {",
    "    return this.greetings.create(ctx.body.message);",
    "  }",
    "}",
    "",
  ].join("\n");

  const moduleFile = [
    'import { defineModule } from "@sunxjs/core";',
    'import { GreetingsController } from "./controller.ts";',
    'import { GreetingRepository } from "./repository.ts";',
    'import { GreetingService } from "./service.ts";',
    "",
    "export const GreetingsModule = defineModule({",
    '  name: "GreetingsModule",',
    "  providers: [GreetingRepository, GreetingService, GreetingsController],",
    "  exports: [GreetingService],",
    "});",
    "",
  ].join("\n");

  return [
    { path: "src/modules/greetings/schemas.ts", content: schemas },
    { path: "src/modules/greetings/repository.ts", content: repository },
    { path: "src/modules/greetings/service.ts", content: service },
    { path: "src/modules/greetings/controller.ts", content: controller },
    { path: "src/modules/greetings/module.ts", content: moduleFile },
  ];
}

function renderStandardAppFiles(): GeneratedFile[] {
  const appModule = [
    'import { defineModule } from "@sunxjs/core";',
    'import { HttpModule } from "@sunxjs/http";',
    'import { jsonFormat, LoggerModule, prettyFormat } from "@sunxjs/logger";',
    'import { GreetingsModule } from "./modules/greetings/module.ts";',
    "",
    'const isProd = process.env.NODE_ENV === "production";',
    "",
    "export const RootModule = defineModule({",
    '  name: "RootModule",',
    "  imports: [",
    "    LoggerModule.forRoot({",
    '      level: isProd ? "info" : "debug",',
    "      format: isProd ? jsonFormat() : prettyFormat(),",
    "    }),",
    "    GreetingsModule,",
    '    HttpModule.forRoot({ prefix: "/api/v1" }),',
    "  ],",
    "});",
    "",
  ].join("\n");

  const appFile = [
    'import type { Logger } from "@sunxjs/core";',
    'import { HttpFactory, type HttpApp } from "@sunxjs/http";',
    'import { cors } from "@sunxjs/http-cors";',
    'import { health } from "@sunxjs/http-health";',
    'import { helmet } from "@sunxjs/http-helmet";',
    'import { httpLogging } from "@sunxjs/logger/http";',
    'import { RootModule } from "./app.module.ts";',
    "",
    "export async function buildApp(logger?: Logger): Promise<HttpApp> {",
    "  const app = await HttpFactory.create(RootModule, {",
    "    ...(logger ? { logger } : {}),",
    "    closeTimeout: 10_000,",
    "  });",
    "",
    "  app.use(",
    "    httpLogging({",
    '      ignore: (ctx) => ctx.path === "/health" || ctx.path === "/ready",',
    "    }),",
    "    helmet(),",
    "    cors(),",
    "    health({",
    '      livenessPath: "/health",',
    '      readinessPath: "/ready",',
    "    }),",
    "  );",
    "",
    "  return app;",
    "}",
    "",
  ].join("\n");

  const mainFile = [
    'import { LOGGER } from "@sunxjs/core";',
    'import { buildApp } from "./app.ts";',
    "",
    "const app = await buildApp();",
    "app.enableShutdownHooks();",
    "",
    "const port = Number(process.env.BUN_PORT ?? process.env.PORT ?? 3000);",
    "const server = await app.listen(port);",
    'app.get(LOGGER).info("Application is running", {',
    '  event: "app.listening",',
    "  url: server.url?.toString(),",
    "});",
    "",
  ].join("\n");

  return [
    { path: "src/app.module.ts", content: appModule },
    { path: "src/app.ts", content: appFile },
    { path: "src/main.ts", content: mainFile },
  ];
}

function renderStandardTest(): GeneratedFile {
  return {
    path: "test/app.e2e.test.ts",
    content: [
      'import { afterAll, beforeAll, describe, expect, test } from "bun:test";',
      'import { createLogger } from "@sunxjs/core";',
      'import type { HttpApp } from "@sunxjs/http";',
      'import { buildApp } from "../src/app.ts";',
      "",
      'describe("App e2e", () => {',
      "  let app: HttpApp;",
      "",
      "  beforeAll(async () => {",
      '    app = await buildApp(createLogger({ level: "silent" }));',
      "  });",
      "",
      "  afterAll(async () => {",
      "    await app.close();",
      "  });",
      "",
      '  test("GET /health reports ok", async () => {',
      '    const res = await app.inject("/health");',
      "    expect(res.status).toBe(200);",
      "  });",
      "",
      '  test("POST and GET /api/v1/greetings work end-to-end", async () => {',
      "    const createdRes = await app.inject({",
      '      method: "POST",',
      '      url: "/api/v1/greetings",',
      '      json: { message: "Hello Sunx" },',
      "    });",
      "    expect(createdRes.status).toBe(201);",
      '    expect(createdRes.headers.get("x-request-id")).toBeTruthy();',
      "",
      "    const created = (await createdRes.json()) as { id: string; message: string };",
      '    expect(created.message).toBe("Hello Sunx");',
      "",
      '    const listRes = await app.inject("/api/v1/greetings");',
      "    expect(listRes.status).toBe(200);",
      "    const body = (await listRes.json()) as { items: Array<{ id: string }> };",
      "    expect(body.items.some((item) => item.id === created.id)).toBe(true);",
      "  });",
      "",
      '  test("POST /api/v1/greetings rejects empty message", async () => {',
      "    const res = await app.inject({",
      '      method: "POST",',
      '      url: "/api/v1/greetings",',
      '      json: { message: "" },',
      "    });",
      "    expect(res.status).toBe(400);",
      "  });",
      "});",
      "",
    ].join("\n"),
  };
}

function renderMinimalAppFiles(transform: boolean): GeneratedFile[] {
  const appModule = [
    "import { defineModule" + (transform ? "" : ", Injectable") + ' } from "@sunxjs/core";',
    'import { Controller, Get, HttpModule } from "@sunxjs/http";',
    "",
    ...(transform ? [] : ["@Injectable()"]),
    '@Controller("/")',
    "export class AppController {",
    '  @Get("/")',
    "  hello() {",
    '    return { message: "Hello from Sunx!" };',
    "  }",
    "}",
    "",
    "export const RootModule = defineModule({",
    '  name: "RootModule",',
    "  imports: [HttpModule.forRoot()],",
    "  providers: [AppController],",
    "});",
    "",
  ].join("\n");

  const appFile = [
    'import { createLogger, type Logger } from "@sunxjs/core";',
    'import { HttpFactory, type HttpApp } from "@sunxjs/http";',
    'import { RootModule } from "./app.module.ts";',
    "",
    "export async function buildApp(logger: Logger = createLogger()): Promise<HttpApp> {",
    "  return HttpFactory.create(RootModule, { logger });",
    "}",
    "",
  ].join("\n");

  const mainFile = [
    'import { LOGGER } from "@sunxjs/core";',
    'import { buildApp } from "./app.ts";',
    "",
    "const app = await buildApp();",
    "app.enableShutdownHooks();",
    "",
    "const port = Number(process.env.BUN_PORT ?? process.env.PORT ?? 3000);",
    "const server = await app.listen(port);",
    'app.get(LOGGER).info("Application is running", {',
    '  event: "app.listening",',
    "  url: server.url?.toString(),",
    "});",
    "",
  ].join("\n");

  return [
    { path: "src/app.module.ts", content: appModule },
    { path: "src/app.ts", content: appFile },
    { path: "src/main.ts", content: mainFile },
  ];
}

function renderMinimalTest(): GeneratedFile {
  return {
    path: "test/app.e2e.test.ts",
    content: [
      'import { afterAll, beforeAll, describe, expect, test } from "bun:test";',
      'import { createLogger } from "@sunxjs/core";',
      'import type { HttpApp } from "@sunxjs/http";',
      'import { buildApp } from "../src/app.ts";',
      "",
      'describe("Minimal app e2e", () => {',
      "  let app: HttpApp;",
      "",
      "  beforeAll(async () => {",
      '    app = await buildApp(createLogger({ level: "silent" }));',
      "  });",
      "",
      "  afterAll(async () => {",
      "    await app.close();",
      "  });",
      "",
      '  test("GET / returns greeting", async () => {',
      '    const res = await app.inject("/");',
      "    expect(res.status).toBe(200);",
      '    expect(await res.json()).toEqual({ message: "Hello from Sunx!" });',
      "  });",
      "});",
      "",
    ].join("\n"),
  };
}

/** Builds the complete file list for a new Sunx project (`standard` or `minimal`). */
export function buildProjectFiles(options: ProjectTemplateOptions): readonly GeneratedFile[] {
  const files: GeneratedFile[] = [
    { path: "package.json", content: renderPackageJson(options) },
    { path: "tsconfig.json", content: renderTsconfig() },
    { path: "bunfig.toml", content: renderBunfig(options.transform) },
    { path: "sunx.config.ts", content: renderSunxConfig(options.transform) },
    { path: ".gitignore", content: renderGitignore() },
    { path: "README.md", content: renderReadme(options) },
  ];

  if (options.template === "minimal") {
    files.push(...renderMinimalAppFiles(options.transform));
    if (options.includeTests) files.push(renderMinimalTest());
  } else {
    files.push(...renderStandardGreetingFiles(options.transform));
    files.push(...renderStandardAppFiles());
    if (options.includeTests) files.push(renderStandardTest());
  }

  return files;
}
