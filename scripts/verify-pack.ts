import { cpSync, existsSync, mkdirSync, mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, relative, resolve } from "node:path";
import { publint } from "publint";
import { formatMessage } from "publint/utils";

interface ExportEntry {
  readonly types?: string;
  readonly default?: string;
}

interface PackageManifest {
  readonly name: string;
  readonly version: string;
  readonly license?: string;
  readonly publishConfig?: { readonly access?: string };
  readonly exports?: Readonly<Record<string, ExportEntry | string>>;
  readonly bin?: Readonly<Record<string, string>>;
  readonly dependencies?: Readonly<Record<string, string>>;
  readonly peerDependencies?: Readonly<Record<string, string>>;
  readonly peerDependenciesMeta?: Readonly<Record<string, { readonly optional?: boolean }>>;
  readonly optionalDependencies?: Readonly<Record<string, string>>;
}

const repoRoot = resolve(import.meta.dir, "..");
const rootPkg = (await Bun.file(join(repoRoot, "package.json")).json()) as {
  readonly workspaces: readonly string[];
};

const tempRoot = mkdtempSync(join(tmpdir(), "sunxjs-pack-verify-"));
const tarballsDir = join(tempRoot, "tarballs");
const unpackedDir = join(tempRoot, "unpacked");
const consumerDir = join(tempRoot, "consumer");
mkdirSync(tarballsDir, { recursive: true });
mkdirSync(unpackedDir, { recursive: true });
mkdirSync(consumerDir, { recursive: true });

async function exec(
  cmd: readonly string[],
  cwd: string,
): Promise<{ stdout: string; stderr: string; code: number }> {
  const proc = Bun.spawn([...cmd], { cwd, stdout: "pipe", stderr: "pipe" });
  const [stdout, stderr, code] = await Promise.all([
    new Response(proc.stdout).text(),
    new Response(proc.stderr).text(),
    proc.exited,
  ]);
  return { stdout, stderr, code };
}

try {
  const packedTarballs = new Map<string, string>();
  const failures: string[] = [];

  console.log(`Packing and auditing ${rootPkg.workspaces.length} workspace packages...`);

  for (const ws of rootPkg.workspaces) {
    const pkgDir = join(repoRoot, ws);
    const srcManifest = (await Bun.file(join(pkgDir, "package.json")).json()) as PackageManifest;

    // 1. Pack tarball using bun pm pack (rewrites workspace:* just like bun publish)
    const pack = await exec(
      [process.execPath, "pm", "pack", "--destination", tarballsDir, "--quiet"],
      pkgDir,
    );
    if (pack.code !== 0) {
      failures.push(`[${srcManifest.name}] bun pm pack failed:\n${pack.stderr}\n${pack.stdout}`);
      continue;
    }
    const tgzName = pack.stdout.trim().split(/\r?\n/).pop()!.trim();
    const tgzPath = existsSync(tgzName) ? tgzName : join(tarballsDir, tgzName);
    packedTarballs.set(srcManifest.name, tgzPath);

    // 2. Extract tarball and inspect contents + packed package.json
    const folder = ws.replace(/[\\/]/g, "-");
    const pkgUnpackDir = join(unpackedDir, folder);
    mkdirSync(pkgUnpackDir, { recursive: true });
    // GNU tar interprets a Windows drive prefix (C:) as a remote host.
    const archive = relative(pkgUnpackDir, tgzPath).replaceAll("\\", "/");
    const untar = await exec(["tar", "-xzf", archive], pkgUnpackDir);
    if (untar.code !== 0) {
      failures.push(`[${srcManifest.name}] tar extract failed:\n${untar.stderr}`);
      continue;
    }

    const pkgRoot = join(pkgUnpackDir, "package");
    const packedPkg = (await Bun.file(join(pkgRoot, "package.json")).json()) as PackageManifest;

    // Validate mandatory fields
    if (!packedPkg.version) failures.push(`[${packedPkg.name}] Missing version`);
    if (packedPkg.license !== "MIT") failures.push(`[${packedPkg.name}] Missing MIT license`);
    if (packedPkg.publishConfig?.access !== "public") {
      failures.push(`[${packedPkg.name}] publishConfig.access must be "public"`);
    }
    if (!existsSync(join(pkgRoot, "LICENSE"))) {
      failures.push(`[${packedPkg.name}] Missing LICENSE in tarball`);
    }
    if (!existsSync(join(pkgRoot, "README.md"))) {
      failures.push(`[${packedPkg.name}] Missing README.md in tarball`);
    }

    // Validate no leaked dev directories
    for (const forbidden of ["test", "bench", "examples", "src"]) {
      if (existsSync(join(pkgRoot, forbidden))) {
        failures.push(
          `[${packedPkg.name}] Unexpected "${forbidden}/" directory leaked into tarball`,
        );
      }
    }

    // Validate no raw workspace:* protocol remains in packed manifest
    for (const [section, deps] of [
      ["dependencies", packedPkg.dependencies],
      ["peerDependencies", packedPkg.peerDependencies],
      ["optionalDependencies", packedPkg.optionalDependencies],
    ] as const) {
      if (!deps) continue;
      for (const [dep, spec] of Object.entries(deps)) {
        if (spec.startsWith("workspace:")) {
          failures.push(
            `[${packedPkg.name}] Unresolved workspace protocol in ${section}.${dep}: "${spec}"`,
          );
        }
      }
    }

    // Validate every export & bin target exists inside tarball
    if (packedPkg.exports) {
      for (const [subpath, target] of Object.entries(packedPkg.exports)) {
        const paths =
          typeof target === "string"
            ? [target]
            : Object.values(target).filter((v): v is string => typeof v === "string");
        for (const rel of paths) {
          if (!existsSync(join(pkgRoot, rel))) {
            failures.push(`[${packedPkg.name}] Missing packed export "${subpath}" -> ${rel}`);
          }
        }
      }
    }
    if (packedPkg.bin) {
      for (const [cmd, rel] of Object.entries(packedPkg.bin)) {
        const binPath = join(pkgRoot, rel);
        if (!existsSync(binPath)) {
          failures.push(`[${packedPkg.name}] Missing packed bin "${cmd}" -> ${rel}`);
        } else {
          const text = await Bun.file(binPath).text();
          if (!text.startsWith("#!/usr/bin/env bun")) {
            failures.push(`[${packedPkg.name}] Packed bin "${cmd}" is missing #!/usr/bin/env bun`);
          }
        }
      }
    }

    // Validate no raw .ts relative specifiers inside packed .d.ts files
    for await (const rel of new Bun.Glob("**/*.d.ts").scan(pkgRoot)) {
      const text = await Bun.file(join(pkgRoot, rel)).text();
      if (/(?:from|import)\s*\(?["']\.\.?\/[^"']+?\.ts["']/.test(text)) {
        failures.push(`[${packedPkg.name}] Raw .ts relative import found in ${rel}`);
      }
    }

    // Validate root entry "." does not statically import optional peerDependencies
    const optionalPeers = Object.entries(packedPkg.peerDependenciesMeta ?? {})
      .filter(([, meta]) => meta?.optional === true)
      .map(([name]) => name);
    const rootExport = packedPkg.exports?.["."];
    const rootEntryRel =
      typeof rootExport === "string"
        ? rootExport
        : typeof rootExport?.default === "string"
          ? rootExport.default
          : undefined;
    if (optionalPeers.length > 0 && rootEntryRel) {
      const visited = new Set<string>();
      const queue: string[] = [resolve(pkgRoot, rootEntryRel)];
      while (queue.length > 0) {
        const current = queue.pop()!;
        if (visited.has(current) || !existsSync(current)) continue;
        visited.add(current);
        const code = await Bun.file(current).text();
        for (const match of code.matchAll(
          /^\s*(?:import|export)\s+[^;]*?from\s+["']([^"']+)["']/gm,
        )) {
          const spec = match[1]!;
          if (spec.startsWith(".")) {
            queue.push(resolve(current, "..", spec));
            continue;
          }
          for (const peer of optionalPeers) {
            if (spec === peer || spec.startsWith(`${peer}/`)) {
              failures.push(
                `[${packedPkg.name}] Root entry transitively static-imports optional peer "${peer}" via ${relative(pkgRoot, current)}`,
              );
            }
          }
        }
      }
    }

    // 3. Run publint against the unpacked tarball
    const { messages } = await publint({ pkgDir: pkgRoot, strict: true });
    for (const msg of messages) {
      if (msg.type === "error" || msg.type === "warning") {
        failures.push(
          `[${packedPkg.name}] publint (${msg.type}): ${formatMessage(msg, packedPkg as never)}`,
        );
      }
    }

    console.log(`  ✓ ${packedPkg.name}@${packedPkg.version} packed + publint clean`);
  }

  if (failures.length > 0) {
    console.error("\nPack verification failed:\n" + failures.map((f) => `  - ${f}`).join("\n"));
    process.exit(1);
  }

  // 4. External consumer smoke test (fresh project outside workspace, standard TS config without allowImportingTsExtensions)
  console.log("\nRunning external consumer install, runtime, CLI, and TypeScript smoke test...");

  const consumerDeps: Record<string, string> = {};
  for (const [name, tgzPath] of packedTarballs) {
    consumerDeps[name] = `file:${tgzPath}`;
  }
  await Bun.write(
    join(consumerDir, "package.json"),
    JSON.stringify(
      {
        name: "sunxjs-consumer-smoke",
        private: true,
        type: "module",
        dependencies: consumerDeps,
        overrides: consumerDeps,
      },
      null,
      2,
    ) + "\n",
  );

  // Copy @types/bun reference and standard strict tsconfig (NO allowImportingTsExtensions!)
  await Bun.write(
    join(consumerDir, "tsconfig.json"),
    JSON.stringify(
      {
        compilerOptions: {
          target: "ESNext",
          module: "ESNext",
          moduleResolution: "bundler",
          strict: true,
          noEmit: true,
          skipLibCheck: true,
          typeRoots: [join(repoRoot, "node_modules", "@types")],
        },
        include: ["smoke.ts"],
      },
      null,
      2,
    ) + "\n",
  );

  await Bun.write(
    join(consumerDir, "smoke.ts"),
    `import { Config, defineModule, Global, Module } from "@sunxjs/core";
import { isRecord } from "@sunxjs/core/internal";
import {
  Controller,
  defineRouteSchemas,
  Get,
  getSession,
  HttpFactory,
  HttpModule,
  MemorySessionStore,
  Post,
  type HttpContext,
  type RouteContext,
} from "@sunxjs/http";
import { basicAuth, getBasicAuthUser } from "@sunxjs/http-basic-auth";
import { bodyLimit } from "@sunxjs/http-body-limit";
import {
  cache as httpCache,
  MemoryResponseCacheStore,
  SqliteResponseCacheStore,
} from "@sunxjs/http-cache";
import { compress } from "@sunxjs/http-compress";
import { cors } from "@sunxjs/http-cors";
import { csrf } from "@sunxjs/http-csrf";
import { etag } from "@sunxjs/http-etag";
import { health } from "@sunxjs/http-health";
import { helmet } from "@sunxjs/http-helmet";
import { ipFilter } from "@sunxjs/http-ip-filter";
import { decodeMsgpack, encodeMsgpack, msgpack } from "@sunxjs/http-msgpack";
import { proxy, reverseProxy } from "@sunxjs/http-proxy";
import { rateLimit } from "@sunxjs/http-rate-limit";
import { serveStatic } from "@sunxjs/http-static";
import { timing } from "@sunxjs/http-timing";
import { signWebhookPayload, webhook } from "@sunxjs/http-webhook";
import { AuthModule, AuthError, defineAuth, getCurrentSession, type AuthServiceOf } from "@sunxjs/auth";
import { createGraphQLAuth } from "@sunxjs/auth/graphql";
import { createHttpAuth, HttpAuthModule } from "@sunxjs/auth/http";
import { CacheModule } from "@sunxjs/cache";
import { LoggerModule } from "@sunxjs/logger";
import { createPrometheusTelemetry, ObservabilityModule } from "@sunxjs/observability";
import { authTelemetry } from "@sunxjs/observability/auth";
import { idempotencyTelemetry } from "@sunxjs/observability/idempotency";
import { resilienceTelemetry } from "@sunxjs/observability/resilience";
import { sqlTelemetry } from "@sunxjs/observability/sql";
import { OpenApiModule, generateTypeScriptClient } from "@sunxjs/openapi";
import { DevToolsModule } from "@sunxjs/devtools";
import { defineMcpServer, McpModule } from "@sunxjs/mcp";
import { createHttpClient, defineHttpContract } from "@sunxjs/http/client";
import { MemoryWebSocketPubSub } from "@sunxjs/http/pubsub";
import { hotServe } from "@sunxjs/http/hmr";
import { MemoryScheduleLock } from "@sunxjs/schedule";
import { retainDevResource } from "@sunxjs/core";
import { defineProcedure, defineRpcRouter } from "@sunxjs/rpc";
import { Sql, SqlModule, unwrapSql } from "@sunxjs/sql";
import { createTestClock, Test } from "@sunxjs/testing";
import { createTransformPlugin } from "@sunxjs/transform";
void [generateTypeScriptClient, DevToolsModule, defineMcpServer, McpModule, createHttpClient, defineHttpContract, MemoryWebSocketPubSub, hotServe, MemoryScheduleLock, retainDevResource];

// Verify subpath singleton identity (--splitting): @sunxjs/auth and @sunxjs/auth/http must share ALS & AuthError
const smokeAuth = defineAuth({ realm: "smoke" });
const smokeHttp = createHttpAuth(smokeAuth);
const smokeGqlAuth = createGraphQLAuth(smokeAuth);

// Zero-arg base class needs no @Injectable(), and @Global() exports across siblings without re-imports
class GreeterService {
  greet(name: string): string {
    return \`hello \${name}\`;
  }
}

@Global()
@Module({ providers: [GreeterService], exports: [GreeterService] })
class SharedGreeterModule {}

const hiRoute = defineRouteSchemas({
  path: "/hi/:name",
});

@Controller("/api")
class SmokeController {
  constructor(
    private readonly greeter: GreeterService,
    private readonly auth: AuthServiceOf<typeof smokeAuth>,
  ) {}

  @Get(hiRoute)
  hi(ctx: RouteContext<typeof hiRoute>) {
    ctx.session.set("lastGreeted", ctx.rawParams.name);
    return { message: this.greeter.greet(ctx.rawParams.name) };
  }

  @Post("/login")
  async login() {
    const res = await this.auth.login("u-1");
    return { token: res.token };
  }

  @Get("/secret")
  @smokeHttp.RequireAuth()
  secret(ctx: HttpContext) {
    const session = smokeHttp.requireSession(ctx);
    const alsSession = getCurrentSession(smokeAuth);
    return { subjectId: session.subjectId, alsMatch: alsSession?.sessionId === session.sessionId };
  }

  @Post("/webhook")
  hook(ctx: HttpContext) {
    return {
      verified: ctx.webhook?.verified === true,
      event: ctx.webhook?.json<{ type: string }>().type,
    };
  }
}

// Explicit inject for auth token alongside transform-inferred GreeterService
(SmokeController as unknown as { inject?: readonly unknown[] }).inject = [
  GreeterService,
  smokeAuth.token,
];

const authMod = AuthModule.forRealm(smokeAuth, {});
const httpAuthMod = HttpAuthModule.forRealm(smokeAuth, {
  imports: [authMod],
  ...smokeHttp.options,
});
const feature = defineModule({
  name: "SmokeFeature",
  imports: [authMod],
  providers: [SmokeController],
});

const telemetry = createPrometheusTelemetry();
// Zero-glue: no manual httpTelemetry(telemetry) or smokeHttp.middlewareToken required!
const http = HttpModule.forRoot({
  controllers: [{ controller: SmokeController, module: feature }],
  session: {
    secret: "smoke-secret-key",
    store: new MemorySessionStore(100),
  },
  middleware: [
    helmet(),
    timing(),
    ipFilter({ deny: ["198.51.100.254"] }),
    cors({ origin: "https://app.sunx.dev" }),
    health(),
    bodyLimit({ maxBytes: 1024 * 64 }),
    rateLimit({ limit: 100, window: 60_000 }),
    msgpack(),
    compress({ threshold: 4096 }),
    etag(),
    csrf({ skip: () => true }),
    { ...webhook({ secret: "smoke-wh-secret" }), matchPaths: ["/api/webhook"] },
    proxy({ prefix: "/proxy-upstream", stripPrefix: true, target: "http://127.0.0.1:65530" }),
    serveStatic({ root: "." }),
  ],
});

const sqlMod = SqlModule.forRoot({ adapter: "sqlite", filename: ":memory:" });
const app = await HttpFactory.create(
  {
    name: "ConsumerSmoke",
    imports: [
      SharedGreeterModule,
      authMod,
      httpAuthMod,
      feature,
      sqlMod,
      CacheModule.forRoot(),
      LoggerModule.forRoot({ level: "silent" }),
      ObservabilityModule.forRoot(telemetry),
      OpenApiModule.forRoot({ title: "Smoke", version: "0.0.1", modules: [feature] }),
      http,
    ],
  },
  {
    config: new Config({ nested: { a: { b: { c: { d: "ok" } } } } }),
    autoBootstrap: true,
  },
);

if (app.config.selectOrThrow((v) => v.nested.a.b.c.d, "nested.a.b.c.d") !== "ok") {
  throw new Error("Config.selectOrThrow smoke failed");
}

const db = app.get(Sql);
const [pingRow] = await db<{ ok: number }[]>\`SELECT 1 AS ok\`;
if (pingRow?.ok !== 1 || !unwrapSql(db)) {
  throw new Error(\`SQL smoke failed: \${JSON.stringify(pingRow)}\`);
}

const ok = await app.inject({
  method: "GET",
  path: "/api/hi/sunxjs",
  headers: { origin: "https://app.sunx.dev" },
});
if (ok.status !== 200) throw new Error(\`Expected 200, got \${ok.status}\`);
if (ok.headers.get("access-control-allow-origin") !== "https://app.sunx.dev") {
  throw new Error("CORS middleware smoke failed");
}
if (ok.headers.get("x-content-type-options") !== "nosniff") {
  throw new Error("Helmet middleware smoke failed");
}
if (!ok.headers.get("etag") || !ok.headers.get("server-timing") || !ok.headers.getSetCookie().length) {
  throw new Error("ETag / Timing / built-in Session smoke failed");
}
const mpRes = await app.inject({
  method: "GET",
  path: "/api/hi/msgpack",
  headers: { accept: "application/msgpack" },
});
const mpDecoded = decodeMsgpack(new Uint8Array(await mpRes.arrayBuffer())) as { message: string };
if (
  mpRes.headers.get("content-type") !== "application/msgpack" ||
  mpDecoded.message !== "hello msgpack" ||
  !encodeMsgpack(mpDecoded).byteLength
) {
  throw new Error("Msgpack middleware smoke failed");
}
const whSigned = signWebhookPayload({ secret: "smoke-wh-secret", payload: '{"type":"ping"}' });
const whRes = await app.inject({
  method: "POST",
  path: "/api/webhook",
  headers: { "content-type": "application/json", ...whSigned.headers },
  body: '{"type":"ping"}',
});
if (whRes.status !== 201 || ((await whRes.json()) as { event: string }).event !== "ping") {
  throw new Error("Webhook middleware smoke failed");
}
const livez = await app.inject({ method: "GET", path: "/livez" });
if (livez.status !== 200 || typeof getSession !== "function" || reverseProxy !== proxy) {
  throw new Error("Health / Session / Proxy middleware smoke failed");
}
const body = (await ok.json()) as { message: string };
if (body.message !== "hello sunxjs") throw new Error(\`Unexpected body: \${JSON.stringify(body)}\`);

const unauth = await app.inject({ method: "GET", path: "/api/secret" });
if (unauth.status !== 401) throw new Error(\`Expected 401, got \${unauth.status}\`);

const login = await app.inject({ method: "POST", path: "/api/login" });
if (login.status !== 201) throw new Error(\`Expected 201, got \${login.status}\`);
const { token } = (await login.json()) as { token: string };

const authed = await app.inject({
  method: "GET",
  path: "/api/secret",
  headers: { authorization: \`Bearer \${token}\` },
});
if (authed.status !== 200) throw new Error(\`Expected 200 for authed secret, got \${authed.status}\`);
const secretBody = (await authed.json()) as { subjectId: string; alsMatch: boolean };
if (secretBody.subjectId !== "u-1" || !secretBody.alsMatch) {
  throw new Error(\`ALS/Auth subpath singleton mismatch: \${JSON.stringify(secretBody)}\`);
}

const scraped = telemetry.render();
if (!scraped.includes("http_server_requests") && !scraped.includes("http_requests")) {
  throw new Error(\`Expected auto-instrumented HTTP metrics in Prometheus output:\\n\${scraped}\`);
}
if (!scraped.includes("sql_operations")) {
  throw new Error(\`Expected auto-instrumented SQL metrics in Prometheus output:\\n\${scraped}\`);
}

const router = defineRpcRouter({
  ping: defineProcedure.query(() => ({ pong: true })),
});
const testClock = createTestClock();
const candidate: unknown = { ready: true };
if (!isRecord(candidate) || candidate.ready !== true || isRecord([])) {
  throw new Error("Core internal guards failed in the packed consumer");
}
if (
  !router ||
  !testClock ||
  !smokeGqlAuth ||
  typeof Test.createTestingModule !== "function" ||
  typeof createTransformPlugin !== "function" ||
  typeof authTelemetry(telemetry) !== "object" ||
  typeof sqlTelemetry(telemetry) !== "object" ||
  typeof idempotencyTelemetry(telemetry) !== "object" ||
  typeof resilienceTelemetry(telemetry) !== "object" ||
  !AuthError
) {
  throw new Error("Missing expected runtime exports");
}

await app.close();
console.log("Consumer runtime smoke passed: @Global + zero-arg class + DRY routes + zero-glue Auth(HTTP/GraphQL/ALS) + SQL + Config.selectOrThrow + Auto-Observability + OpenAPI + RPC + Testing");
`,
  );

  const install = await exec([process.execPath, "install", "--no-cache"], consumerDir);
  if (install.code !== 0) {
    throw new Error(`Consumer bun install failed:\n${install.stdout}\n${install.stderr}`);
  }

  // Run TypeScript compiler from repo's node_modules against the consumer project (standard bundler resolution, NO allowImportingTsExtensions!)
  const tscBin = join(
    repoRoot,
    "node_modules",
    ".bin",
    process.platform === "win32" ? "tsc.exe" : "tsc",
  );
  const typecheck = await exec([tscBin, "-p", join(consumerDir, "tsconfig.json")], consumerDir);
  if (typecheck.code !== 0) {
    throw new Error(
      `Consumer TypeScript declaration check failed:\n${typecheck.stdout}\n${typecheck.stderr}`,
    );
  }
  console.log("  ✓ Consumer TypeScript check (allowImportingTsExtensions: false) passed");

  // Run consumer script with @sunxjs/transform/preload
  const runSmoke = await exec(
    [process.execPath, "--preload", "@sunxjs/transform/preload", "smoke.ts"],
    consumerDir,
  );
  if (runSmoke.code !== 0) {
    throw new Error(`Consumer runtime smoke failed:\n${runSmoke.stdout}\n${runSmoke.stderr}`);
  }
  console.log(`  ✓ ${runSmoke.stdout.trim()}`);

  // Run packed CLI binary (sunx-openapi --help)
  const cliPath = join(consumerDir, "node_modules", "@sunxjs", "openapi", "dist", "src", "cli.js");
  const cli = await exec([process.execPath, cliPath, "--help"], consumerDir);
  if (cli.code !== 0) {
    throw new Error(`Consumer sunx-openapi CLI failed:\n${cli.stdout}\n${cli.stderr}`);
  }
  console.log("  ✓ Packed sunx-openapi CLI --help passed");

  // Run packed @sunxjs/cli binary (sunx --help + sunx new --dry-run)
  const sunxCliPath = join(consumerDir, "node_modules", "@sunxjs", "cli", "dist", "src", "cli.js");
  const sunxHelp = await exec([process.execPath, sunxCliPath, "--help"], consumerDir);
  if (sunxHelp.code !== 0 || !sunxHelp.stdout.includes("Usage: sunx")) {
    throw new Error(`Consumer @sunxjs/cli --help failed:\n${sunxHelp.stdout}\n${sunxHelp.stderr}`);
  }
  const sunxDryRun = await exec(
    [process.execPath, sunxCliPath, "new", "smoke-app", "--dry-run"],
    consumerDir,
  );
  if (sunxDryRun.code !== 0 || !sunxDryRun.stdout.includes("[dry-run]")) {
    throw new Error(
      `Consumer @sunxjs/cli new --dry-run failed:\n${sunxDryRun.stdout}\n${sunxDryRun.stderr}`,
    );
  }
  console.log("  ✓ Packed @sunxjs/cli (--help & new --dry-run) passed");

  // 5. Minimal isolated consumer test for @sunxjs/observability WITHOUT any optional peers installed
  const obsOnlyDir = join(tempRoot, "consumer-obs-only");
  mkdirSync(obsOnlyDir, { recursive: true });
  const obsOnlyDeps = {
    "@sunxjs/core": `file:${packedTarballs.get("@sunxjs/core")}`,
    "@sunxjs/observability": `file:${packedTarballs.get("@sunxjs/observability")}`,
  };
  await Bun.write(
    join(obsOnlyDir, "package.json"),
    JSON.stringify(
      {
        name: "sunxjs-obs-only-smoke",
        private: true,
        type: "module",
        dependencies: obsOnlyDeps,
        overrides: obsOnlyDeps,
      },
      null,
      2,
    ) + "\n",
  );
  await Bun.write(
    join(obsOnlyDir, "smoke.ts"),
    `import { createApp, defineModule } from "@sunxjs/core";
import {
  createPrometheusTelemetry,
  httpTelemetry,
  ObservabilityModule,
  queueTelemetry,
  scheduleTelemetry,
  TELEMETRY,
} from "@sunxjs/observability";

const prom = createPrometheusTelemetry({ prefix: "iso" });
const app = createApp(
  defineModule({
    name: "IsoObs",
    imports: [ObservabilityModule.forRoot(prom)],
  }),
);
await app.init();
if (app.get(TELEMETRY) !== prom) throw new Error("TELEMETRY mismatch");
if (
  typeof httpTelemetry(prom).handle !== "function" ||
  typeof queueTelemetry(prom).record !== "function" ||
  typeof scheduleTelemetry(app.events, prom) !== "function"
) {
  throw new Error("Observability adapters failed without optional peers");
}
prom.counter("iso.ok", 1);
if (!prom.render().includes("iso_ok")) throw new Error("Prometheus render failed");
await app.close();
console.log("Minimal @sunxjs/observability consumer (zero optional peers) passed");
`,
  );
  const obsInstall = await exec([process.execPath, "install", "--no-cache"], obsOnlyDir);
  if (obsInstall.code !== 0) {
    throw new Error(
      `Isolated @sunxjs/observability install failed:\n${obsInstall.stdout}\n${obsInstall.stderr}`,
    );
  }
  const obsRun = await exec([process.execPath, "smoke.ts"], obsOnlyDir);
  if (obsRun.code !== 0) {
    throw new Error(
      `Isolated @sunxjs/observability runtime failed:\n${obsRun.stdout}\n${obsRun.stderr}`,
    );
  }
  console.log(`  ✓ ${obsRun.stdout.trim()}`);

  // 6. Isolated non-HTTP consumer test for @sunxjs/resilience (WITHOUT @sunxjs/http installed)
  //    plus static verification that @sunxjs/idempotency/core packed output has zero @sunxjs/http imports
  const noHttpDir = join(tempRoot, "consumer-no-http");
  mkdirSync(noHttpDir, { recursive: true });
  const noHttpDeps = {
    "@sunxjs/core": `file:${packedTarballs.get("@sunxjs/core")}`,
    "@sunxjs/resilience": `file:${packedTarballs.get("@sunxjs/resilience")}`,
  };
  await Bun.write(
    join(noHttpDir, "package.json"),
    JSON.stringify(
      {
        name: "sunxjs-no-http-smoke",
        private: true,
        type: "module",
        dependencies: noHttpDeps,
        overrides: noHttpDeps,
      },
      null,
      2,
    ) + "\n",
  );
  await Bun.write(
    join(noHttpDir, "smoke.ts"),
    `import { createApp, defineModule } from "@sunxjs/core";
import { ResilienceModule, ResilienceRegistry, retry, timeout } from "@sunxjs/resilience";

const app = createApp(
  defineModule({
    name: "NoHttpResilience",
    imports: [
      ResilienceModule.forRoot({
        policies: {
          job: () => retry({ maxAttempts: 2, baseDelay: 1 }),
          fast: () => timeout({ timeout: 500 }),
        },
      }),
    ],
  }),
);
await app.init();
const reg = app.get(ResilienceRegistry);
const out = await reg.execute("job", () => "resilience-no-http-ok");
if (out !== "resilience-no-http-ok") throw new Error("Unexpected resilience output");
await app.close();
console.log("Minimal @sunxjs/resilience consumer (without @sunxjs/http) passed");
`,
  );
  const noHttpInstall = await exec([process.execPath, "install", "--no-cache"], noHttpDir);
  if (noHttpInstall.code !== 0) {
    throw new Error(
      `Isolated @sunxjs/resilience install failed:\n${noHttpInstall.stdout}\n${noHttpInstall.stderr}`,
    );
  }
  if (existsSync(join(noHttpDir, "node_modules", "@sunxjs", "http"))) {
    throw new Error("@sunxjs/http must not be installed when consuming @sunxjs/resilience alone");
  }
  const noHttpRun = await exec([process.execPath, "smoke.ts"], noHttpDir);
  if (noHttpRun.code !== 0) {
    throw new Error(
      `Isolated @sunxjs/resilience runtime failed:\n${noHttpRun.stdout}\n${noHttpRun.stderr}`,
    );
  }
  console.log(`  ✓ ${noHttpRun.stdout.trim()}`);

  // Verify packed @sunxjs/idempotency/core in a truly isolated consumer WITHOUT @sunxjs/http installed
  // and with Bun auto-install disabled (both TypeScript declarations and runtime execution).
  const idempCoreIsoDir = join(tempRoot, "consumer-idempotency-core-no-http");
  const idempCoreIsoScope = join(idempCoreIsoDir, "node_modules", "@sunxjs");
  mkdirSync(idempCoreIsoScope, { recursive: true });
  cpSync(join(unpackedDir, "packages-core", "package"), join(idempCoreIsoScope, "core"), {
    recursive: true,
  });
  cpSync(
    join(unpackedDir, "packages-idempotency", "package"),
    join(idempCoreIsoScope, "idempotency"),
    { recursive: true },
  );
  if (existsSync(join(idempCoreIsoScope, "http"))) {
    throw new Error("@sunxjs/http must not exist in isolated @sunxjs/idempotency/core consumer");
  }
  await Bun.write(
    join(idempCoreIsoDir, "package.json"),
    JSON.stringify({ name: "sunxjs-idempotency-core-no-http", private: true, type: "module" }) +
      "\n",
  );
  await Bun.write(join(idempCoreIsoDir, "bunfig.toml"), '[install]\nauto = "disable"\n');
  await Bun.write(
    join(idempCoreIsoDir, "tsconfig.json"),
    JSON.stringify(
      {
        compilerOptions: {
          target: "ESNext",
          module: "ESNext",
          moduleResolution: "bundler",
          strict: true,
          noEmit: true,
          skipLibCheck: true,
          types: ["bun"],
          typeRoots: [join(repoRoot, "node_modules", "@types")],
        },
        include: ["smoke.ts"],
      },
      null,
      2,
    ) + "\n",
  );
  await Bun.write(
    join(idempCoreIsoDir, "smoke.ts"),
    `import { createApp, defineModule } from "@sunxjs/core";
import {
  buildStorageKey,
  IdempotencyCoreModule,
  IdempotencyService,
  MemoryIdempotencyStore,
  normalizeIdempotencyKey,
  type IdempotencyExecuteResult,
} from "@sunxjs/idempotency/core";

// Prove @sunxjs/http is genuinely unresolvable in this isolated consumer (auto-install disabled)
let httpLoaded = false;
const forbiddenHttpPkg: string = "@sunxjs/http";
try {
  await import(forbiddenHttpPkg);
  httpLoaded = true;
} catch {
  // Expected: @sunxjs/http is absent and auto-install is disabled
}
if (httpLoaded) {
  throw new Error("Expected @sunxjs/http to be unavailable in isolated consumer");
}

const normalized = normalizeIdempotencyKey("  k1  ", 256);
const storageKey = buildStorageKey({ rawKey: normalized, keyPrefix: "jobs" });
if (storageKey !== "jobs:k1") throw new Error("buildStorageKey failed");

const store = new MemoryIdempotencyStore();
const app = createApp(defineModule({ imports: [IdempotencyCoreModule.forRoot({ store })] }));
await app.init();
const svc = app.get(IdempotencyService);
let runs = 0;
const r1: IdempotencyExecuteResult<{ count: number }> = await svc.execute({ key: "k1" }, () => ({
  count: ++runs,
}));
const r2 = await svc.execute({ key: "k1" }, () => ({ count: ++runs }));
if (runs !== 1 || r1.replayed || !r2.replayed || r2.value.count !== 1) {
  throw new Error("Isolated @sunxjs/idempotency/core replay failed");
}
await app.close();
await store.close();
console.log("Isolated packed @sunxjs/idempotency/core (no @sunxjs/http, auto-install disabled) passed");
`,
  );
  const idempCoreTsc = await exec(
    [tscBin, "-p", join(idempCoreIsoDir, "tsconfig.json"), "--listFiles"],
    idempCoreIsoDir,
  );
  if (idempCoreTsc.code !== 0) {
    throw new Error(
      `Isolated @sunxjs/idempotency/core declaration check failed:\n${idempCoreTsc.stdout}\n${idempCoreTsc.stderr}`,
    );
  }
  const loadedDtsFiles = idempCoreTsc.stdout
    .split(/\r?\n/)
    .map((line) => line.trim())
    .filter((line) => line.length > 0);
  if (
    loadedDtsFiles.some((file) => file.includes("@sunxjs/http") || file.includes("@sunxjs\\http"))
  ) {
    throw new Error(
      `Isolated @sunxjs/idempotency/core declaration graph unexpectedly loaded @sunxjs/http:\n${loadedDtsFiles.join("\n")}`,
    );
  }
  for (const dtsFile of loadedDtsFiles) {
    if (!dtsFile.includes("@sunxjs") || !dtsFile.endsWith(".d.ts")) continue;
    const text = await Bun.file(dtsFile).text();
    if (/(?:from|import)\s+["']@sunxjs\/http/.test(text)) {
      throw new Error(`Loaded declaration ${dtsFile} must not import @sunxjs/http`);
    }
  }
  const idempCoreRun = await exec([process.execPath, "smoke.ts"], idempCoreIsoDir);
  if (idempCoreRun.code !== 0) {
    throw new Error(
      `Isolated @sunxjs/idempotency/core runtime failed:\n${idempCoreRun.stdout}\n${idempCoreRun.stderr}`,
    );
  }
  console.log(`  ✓ ${idempCoreRun.stdout.trim()}`);

  // Isolated packed @sunxjs/cli smoke: missing deps gives clear install guidance; project-installed deps succeed
  const cliOnlyDir = join(tempRoot, "consumer-cli-only");
  const cliNoDepsProject = join(tempRoot, "cli-project-no-deps");
  const cliWithDepsProject = join(tempRoot, "cli-project-with-deps");
  mkdirSync(cliOnlyDir, { recursive: true });
  mkdirSync(join(cliNoDepsProject, "src"), { recursive: true });
  mkdirSync(join(cliWithDepsProject, "src"), { recursive: true });

  const cliOnlyDeps = {
    "@sunxjs/cli": `file:${packedTarballs.get("@sunxjs/cli")}`,
  };
  await Bun.write(
    join(cliOnlyDir, "package.json"),
    JSON.stringify(
      {
        name: "sunxjs-cli-only-smoke",
        private: true,
        type: "module",
        dependencies: cliOnlyDeps,
        overrides: cliOnlyDeps,
      },
      null,
      2,
    ) + "\n",
  );
  const cliOnlyInstall = await exec([process.execPath, "install", "--no-cache"], cliOnlyDir);
  if (cliOnlyInstall.code !== 0) {
    throw new Error(
      `Isolated @sunxjs/cli install failed:\n${cliOnlyInstall.stdout}\n${cliOnlyInstall.stderr}`,
    );
  }
  const isolatedCliBin = join(
    cliOnlyDir,
    "node_modules",
    "@sunxjs",
    "cli",
    "dist",
    "src",
    "cli.js",
  );

  // 1) Project without @sunxjs/core or @sunxjs/http must fail with explicit install guidance (never global cache)
  await Bun.write(
    join(cliNoDepsProject, "package.json"),
    JSON.stringify({ name: "cli-no-deps", private: true, type: "module" }) + "\n",
  );
  await Bun.write(join(cliNoDepsProject, "src", "app.module.ts"), "export class AppModule {}\n");

  const missingRoutes = await exec(
    [process.execPath, isolatedCliBin, "routes", "--json"],
    cliNoDepsProject,
  );
  if (missingRoutes.code === 0 || !missingRoutes.stderr.includes("bun add @sunxjs/http")) {
    throw new Error(
      `Isolated CLI routes without @sunxjs/http should fail with install guidance, got code=${missingRoutes.code}:\n${missingRoutes.stdout}\n${missingRoutes.stderr}`,
    );
  }
  const missingGraph = await exec(
    [process.execPath, isolatedCliBin, "graph", "--format", "json"],
    cliNoDepsProject,
  );
  if (missingGraph.code === 0 || !missingGraph.stderr.includes("bun add @sunxjs/core")) {
    throw new Error(
      `Isolated CLI graph without @sunxjs/core should fail with install guidance, got code=${missingGraph.code}:\n${missingGraph.stdout}\n${missingGraph.stderr}`,
    );
  }

  // 2) Project with @sunxjs/core + @sunxjs/http + @sunxjs/transform installed succeeds via isolated CLI binary
  const cliProjectDeps = {
    "@sunxjs/core": `file:${packedTarballs.get("@sunxjs/core")}`,
    "@sunxjs/http": `file:${packedTarballs.get("@sunxjs/http")}`,
    "@sunxjs/transform": `file:${packedTarballs.get("@sunxjs/transform")}`,
  };
  await Bun.write(
    join(cliWithDepsProject, "package.json"),
    JSON.stringify(
      {
        name: "cli-with-deps",
        private: true,
        type: "module",
        dependencies: cliProjectDeps,
        overrides: cliProjectDeps,
      },
      null,
      2,
    ) + "\n",
  );
  await Bun.write(
    join(cliWithDepsProject, "src", "app.module.ts"),
    `import { Injectable, Module } from "@sunxjs/core";
import { Controller, Get, HttpModule } from "@sunxjs/http";

@Injectable()
class PingService {
  ping() {
    return "pong";
  }
}

@Injectable()
@Controller("/health")
class PingController {
  constructor(private readonly svc: PingService) {}
  @Get("/ping")
  ping() {
    return { ok: this.svc.ping() };
  }
}

@Module({
  imports: [HttpModule.forRoot({ banner: false, session: false })],
  providers: [PingService, PingController],
})
export class AppModule {}
`,
  );
  const cliProjectInstall = await exec(
    [process.execPath, "install", "--no-cache"],
    cliWithDepsProject,
  );
  if (cliProjectInstall.code !== 0) {
    throw new Error(
      `CLI fixture project install failed:\n${cliProjectInstall.stdout}\n${cliProjectInstall.stderr}`,
    );
  }
  const okRoutes = await exec(
    [process.execPath, isolatedCliBin, "routes", "--json"],
    cliWithDepsProject,
  );
  if (okRoutes.code !== 0 || !okRoutes.stdout.includes("/health/ping")) {
    throw new Error(
      `Isolated CLI routes with project deps failed (code=${okRoutes.code}):\n${okRoutes.stdout}\n${okRoutes.stderr}`,
    );
  }
  const okGraph = await exec(
    [process.execPath, isolatedCliBin, "graph", "--format", "json"],
    cliWithDepsProject,
  );
  if (okGraph.code !== 0 || !okGraph.stdout.includes("PingController")) {
    throw new Error(
      `Isolated CLI graph with project deps failed (code=${okGraph.code}):\n${okGraph.stdout}\n${okGraph.stderr}`,
    );
  }
  console.log(
    "  ✓ Isolated packed @sunxjs/cli (missing-dep guidance + project-installed routes/graph) passed",
  );

  console.log(
    `\nAll ${rootPkg.workspaces.length} packages passed tarball audit, publint, and external consumer verification!`,
  );
} finally {
  rmSync(tempRoot, { recursive: true, force: true });
}
