import { existsSync } from "node:fs";
import { join, resolve } from "node:path";
import { loadCliConfig } from "../config.ts";
import { CliError, CliUsageError } from "../errors.ts";
import { createColors, type CliIo } from "../io.ts";
import { registerInAppModule } from "./generate/registration.ts";

export interface FeatureSpec {
  readonly id: string;
  readonly packageName: string;
  readonly description: string;
  readonly moduleExport?: string;
  readonly devDependency?: boolean;
  readonly hint?: string;
}

export const FEATURE_CATALOG: readonly FeatureSpec[] = Object.freeze([
  {
    id: "cors",
    packageName: "@sunxjs/http-cors",
    description: "CORS & OPTIONS preflight middleware",
  },
  {
    id: "helmet",
    packageName: "@sunxjs/http-helmet",
    description: "Security headers middleware (HSTS, CSP, etc.)",
  },
  {
    id: "rate-limit",
    packageName: "@sunxjs/http-rate-limit",
    description: "Fixed-window rate limiting middleware",
  },
  {
    id: "csrf",
    packageName: "@sunxjs/http-csrf",
    description: "CSRF Fetch Metadata & double-submit protection",
  },
  {
    id: "compress",
    packageName: "@sunxjs/http-compress",
    description: "Native zstd/br/gzip/deflate response compression",
  },
  {
    id: "health",
    packageName: "@sunxjs/http-health",
    description: "Kubernetes /livez & /readyz probes",
  },
  {
    id: "static",
    packageName: "@sunxjs/http-static",
    description: "Zero-copy static file & SPA middleware",
  },
  {
    id: "cache",
    packageName: "@sunxjs/cache",
    moduleExport: "CacheModule",
    description: "Multi-level LRU & remote cache module",
  },
  {
    id: "openapi",
    packageName: "@sunxjs/openapi",
    moduleExport: "OpenApiModule",
    description: "OpenAPI 3.1/3.2 docs & TypeScript SDK generator",
  },
  {
    id: "auth",
    packageName: "@sunxjs/auth",
    moduleExport: "AuthModule",
    description: "Multi-realm auth, sessions, JWT & RBAC",
  },
  {
    id: "drizzle",
    packageName: "@sunxjs/drizzle",
    moduleExport: "DrizzleModule",
    description: "Drizzle ORM integration with @Transactional()",
  },
  {
    id: "sql",
    packageName: "@sunxjs/sql",
    moduleExport: "SqlModule",
    description: "Native Bun.SQL client module",
  },
  {
    id: "queue",
    packageName: "@sunxjs/queue",
    moduleExport: "QueueModule",
    description: "Background job queues (Memory / Redis / BullMQ / RabbitMQ)",
  },
  {
    id: "schedule",
    packageName: "@sunxjs/schedule",
    moduleExport: "ScheduleModule",
    description: "Cron/Interval/Once scheduler with distributed locks",
  },
  {
    id: "observability",
    packageName: "@sunxjs/observability",
    moduleExport: "ObservabilityModule",
    description: "Tracing & metrics bridges (OTel / Prometheus)",
  },
  {
    id: "logger",
    packageName: "@sunxjs/logger",
    moduleExport: "LoggerModule",
    description: "Structured JSON / Pretty rotating logger",
  },
  {
    id: "mcp",
    packageName: "@sunxjs/mcp",
    moduleExport: "McpModule",
    description: "Model Context Protocol (MCP) server module",
  },
  {
    id: "devtools",
    packageName: "@sunxjs/devtools",
    moduleExport: "DevToolsModule",
    description: "Dev-only visual inspector dashboard (/__sunx)",
    devDependency: true,
  },
  {
    id: "resilience",
    packageName: "@sunxjs/resilience",
    description: "Retry, CircuitBreaker, Bulkhead, Timeout policies",
  },
  {
    id: "idempotency",
    packageName: "@sunxjs/idempotency",
    moduleExport: "IdempotencyModule",
    description: "HTTP & programmatic idempotency replay",
  },
]);

const CATALOG_MAP = new Map<string, FeatureSpec>(FEATURE_CATALOG.map((f) => [f.id, f]));

export interface AddFeaturesOptions {
  readonly features: readonly string[];
  readonly list?: boolean;
  readonly dryRun?: boolean;
  readonly skipInstall?: boolean;
  readonly configPath?: string;
}

export interface AddFeaturesResult {
  readonly added: readonly string[];
  readonly updatedAppModule: boolean;
}

function findAppModulePath(projectRoot: string, sourceRoot: string): string | undefined {
  const candidates = [
    join(projectRoot, sourceRoot, "app.module.ts"),
    join(projectRoot, "src", "app.module.ts"),
    join(projectRoot, "app.module.ts"),
  ];
  return candidates.find((p) => existsSync(p));
}

/** Installs official `@sunxjs/*` integrations and wires module imports into `app.module.ts`. */
export async function addFeatures(
  options: AddFeaturesOptions,
  io: CliIo,
): Promise<AddFeaturesResult> {
  const colors = createColors(io.env, "stdout");
  if (options.list) {
    io.stdout("Available Sunx integrations:");
    const maxId = Math.max(...FEATURE_CATALOG.map((f) => f.id.length));
    for (const f of FEATURE_CATALOG) {
      io.stdout(
        `  ${f.id.padEnd(maxId + 2)} ${f.packageName.padEnd(24)} ${colors.dim(f.description)}`,
      );
    }
    return { added: [], updatedAppModule: false };
  }

  if (options.features.length === 0) {
    throw new CliUsageError(
      'Specify at least one feature to add (e.g. "sunx add cors openapi") or pass --list.',
    );
  }

  const specs: FeatureSpec[] = [];
  for (const raw of options.features) {
    const key = raw.trim().toLowerCase();
    const spec = CATALOG_MAP.get(key);
    if (!spec) {
      const available = FEATURE_CATALOG.map((f) => f.id).join(", ");
      throw new CliUsageError(`Unknown feature "${raw}". Available: ${available}`);
    }
    if (!specs.some((s) => s.id === spec.id)) specs.push(spec);
  }

  const { config, projectRoot } = await loadCliConfig(io.cwd, options.configPath);
  const pkgPath = resolve(projectRoot, "package.json");
  const addedPackages = specs.map((s) => s.packageName);

  if (!options.skipInstall && !options.dryRun) {
    if (!existsSync(pkgPath)) {
      throw new CliError(`package.json not found in "${projectRoot}".`);
    }
    const deps = specs.filter((s) => !s.devDependency).map((s) => s.packageName);
    const devDeps = specs.filter((s) => s.devDependency).map((s) => s.packageName);
    for (const [list, flag] of [
      [deps, []],
      [devDeps, ["-D"]],
    ] as const) {
      if (list.length === 0) continue;
      const args = ["add", ...flag, ...list];
      io.stdout(colors.dim(`> bun ${args.join(" ")}`));
      const proc = Bun.spawn([process.execPath, ...args], {
        cwd: projectRoot,
        stdout: "inherit",
        stderr: "inherit",
      });
      const code = await proc.exited;
      if (code !== 0) {
        throw new CliError(`Package install failed with exit code ${code}.`, code);
      }
    }
  } else if (options.dryRun) {
    io.stdout(`[dry-run] Would install: ${addedPackages.join(", ")}`);
  }

  let updatedAppModule = false;
  const appModulePath = findAppModulePath(projectRoot, config.sourceRoot);
  if (appModulePath) {
    let source = await Bun.file(appModulePath).text();
    let changed = false;
    for (const spec of specs) {
      if (!spec.moduleExport) continue;
      const next = registerInAppModule(source, spec.moduleExport, spec.packageName);
      if (next !== undefined) {
        source = next;
        changed = true;
        io.stdout(
          `${options.dryRun ? "[dry-run] Would register" : "Registered"} ${spec.moduleExport} from ${spec.packageName} in ${appModulePath}`,
        );
      }
    }
    if (changed && !options.dryRun) {
      await Bun.write(appModulePath, source);
      updatedAppModule = true;
    } else if (changed && options.dryRun) {
      updatedAppModule = true;
    }
  }

  if (addedPackages.length > 0 && !options.dryRun) {
    io.stdout(
      colors.green(`Added ${addedPackages.length} feature(s): ${addedPackages.join(", ")}`),
    );
  }
  return { added: addedPackages, updatedAppModule };
}
