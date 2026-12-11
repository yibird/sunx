# Configuration

Two classic configuration pain points in backend services are discovering a missing environment variable only after deploy, and scattering loosely-typed `config.get("http.timeoutMs", 15_000)` calls across business modules where typos go unnoticed and defaults are duplicated everywhere.

`@sunx/core` provides a zero-dependency, **strongly typed configuration system**:

- **Typed `Config<T>` class**: Acts as both a runtime DI token and a TypeScript class. Subclassing `export class AppConfig extends Config<AppConfigValues> {}` preserves full static types across constructor injection and `forRootAsync({ inject: [AppConfig] })`.
- **Ergonomic, typo-proof reads**: Access fields directly via `config.values.http.timeoutMs` (at any depth), or use compile-time-checked `config.get("http.timeoutMs")` / `config.getOrThrow("redis.url")` — misspelled paths fail at typecheck time.
- **Globally visible out of the box**: Passing `{ config }` (or `as: AppConfig`) to `createApp()` binds both `Config` and `AppConfig` as built-in tokens visible to every module without extra imports.
- **Multi-env layering & fail-fast validation**: Base files → environment overlays (`config.production.json`) → environment variables (highest priority) → `schema` validation & defaults before any service is constructed.

## Defining a Typed `AppConfig` (Recommended)

Centralize validation and default values once in `src/config.ts` using any Standard Schema v1 library (Zod, Valibot, ArkType) or a plain validator function, and expose a typed subclass:

```ts
// src/config.ts
import { Config } from "@sunx/core";
import { z } from "zod";

export const appConfigSchema = z.object({
  app: z
    .object({
      name: z.string().default("sunx-app"),
      env: z.enum(["development", "staging", "production"]).default("development"),
    })
    .default({}),
  http: z
    .object({
      hostname: z.string().default("0.0.0.0"),
      port: z.coerce.number().int().min(1).max(65535).default(3000),
      prefix: z.string().default("/api/v1"),
      timeoutMs: z.coerce.number().int().positive().default(15_000),
    })
    .default({}),
  database: z.object({
    url: z.string().url("database.url must be a valid connection URL"),
    pool: z
      .object({
        max: z.coerce.number().int().min(1).max(200).default(20),
      })
      .default({}),
  }),
  redis: z
    .object({
      url: z.string().optional(),
    })
    .default({}),
});

export type AppConfigValues = z.infer<typeof appConfigSchema>;

/** Typed config token: serves as both runtime DI token and exact TypeScript type. */
export class AppConfig extends Config<AppConfigValues> {}
```

:::tip Why Subclass `Config<AppConfigValues>`?

1. **Zero-decorator `@sunx/transform` injection**: Non-generic classes work directly as constructor parameters (`constructor(private readonly config: AppConfig)`) with no `@Injectable` or `Injected<typeof ...>` wrapper.
2. **Exact types in `forRootAsync`**: `inject: [AppConfig]` types the factory parameter as `AppConfig` (instead of untyped `Config<Record<string, unknown>>`), giving full autocomplete and compile-time safety.
3. **Compatible with generic libraries**: When registered via `as: AppConfig` or `new AppConfig(values)`, `@sunx/core` binds the **same instance** under both `AppConfig` and base `Config`, so infrastructure libraries that only know `Config` continue to resolve it seamlessly.

:::

## Reading Configuration (`Config<T>`)

`Config<T>` has three focused members:

```ts
export class Config<T extends object = Record<string, unknown>> {
  readonly values: T;
  get(keyOrPath): /* inferred from T for top-level keys and 2-3 segment dotted paths */;
  getOrThrow(keyOrPath): /* same, narrowed to NonNullable; throws ConfigError on null/undefined */;
}
```

- **`config.values`**: The validated readonly object — ideal for direct property access (`config.values.http.timeoutMs`), destructuring, or paths deeper than 3 segments.
- **`config.get(path)`**: Supports top-level keys and 2–3 segment dotted paths (`"http.port"`, `"database.pool.max"`). Both the path string and return type are **checked at compile time against `T`** (typos such as `config.get("http.timoutMs")` are TypeScript errors). Exact top-level keys containing dots (e.g. `"a.b"`) are matched before splitting. Lookup uses `Object.hasOwn()` strictly and never touches the prototype chain.
- **`config.getOrThrow(path)`**: Guards declared-but-optional/nullable values at runtime, narrowing the return type to `NonNullable<...>` and throwing `ConfigError` (`SWC2017`) only when the value is `undefined` or `null` (`false`, `0`, and `""` are preserved).

```ts
import { AppConfig } from "./config.ts";

export class MailClient {
  constructor(private readonly config: AppConfig) {}

  connect() {
    // 1. Direct property access (recommended — any depth, zero string parsing)
    const { hostname, port, timeoutMs } = this.config.values.http;

    // 2. Compile-time checked dotted path (typed as number)
    const maxPool = this.config.get("database.pool.max");

    // 3. Narrow optional field to string; throws ConfigError (SWC2017) if unset
    const redisUrl = this.config.getOrThrow("redis.url");

    return { hostname, port, timeoutMs, maxPool, redisUrl };
  }
}
```

In unit tests, instantiate `AppConfig` directly in memory without touching the filesystem:

```ts
import { createApp } from "@sunx/core";
import { AppConfig } from "./config.ts";

const app = createApp(RootModule, {
  config: new AppConfig({
    app: { name: "test", env: "development" },
    http: { hostname: "127.0.0.1", port: 3000, prefix: "/api", timeoutMs: 5_000 },
    database: { url: "postgres://localhost/test", pool: { max: 5 } },
    redis: { url: undefined },
  }),
});
```

## Multi-Environment Loading with `loadConfig()`

`loadConfig()` scans a directory (defaulting to `process.cwd()`) in deterministic order, deep-merges matching files, overlays environment variables, validates via `schema`, and returns a typed `loaded.config`:

```text
1. config.{json,yaml,yml,js,mjs,cjs,ts,mts,cts}           (base defaults)
2. config.<env1>.{json,yaml,yml,js,mjs,cjs,ts,mts,cts}    (first active profile)
3. config.<env2>.{json,yaml,yml,js,mjs,cjs,ts,mts,cts}    (second active profile, if any)
4. Environment variable overlay (when `env` is enabled, highest precedence)
5. `schema` validation, coercion, and defaults
6. Wrapped in `as` (defaults to `Config`) as `loaded.config`
```

### Extension Priority & Supported Formats

The default order is exported as `CONFIG_EXTENSIONS`:

1. **JSON**: `.json` (automatically strips UTF-8 BOM)
2. **YAML**: `.yaml`, `.yml` (uses Bun's native `Bun.YAML`, zero third-party deps)
3. **JS / TS modules**: `.js`, `.mjs`, `.cjs`, `.ts`, `.mts`, `.cts`

JS/TS modules resolve exports in priority order: `export default` → `export const config` → module namespace object. If the export is a **function (sync or async)**, the loader calls it with `{ environment }`:

```ts
// config/config.production.ts
export default async ({ environment }: { environment: readonly string[] }) => ({
  app: { env: "production" },
  http: {
    port: 8080,
    timeoutMs: 15_000,
  },
});
```

### Deep Merge & Environment Name Rules

- **Plain objects merge recursively**: Later layers override only matching nested keys while preserving sibling keys.
- **Arrays and non-plain objects replace wholesale**: Arrays, primitives, `Date`, `RegExp`, `Map`, `Set`, `URL`, and class instances replace prior values cleanly rather than collapsing into `{}`.
- **Strict environment names**: `environment` accepts a single string (`"production"`) or ordered array (`["production", "eu-west"]`, deduplicated); each name must match `/^[A-Za-z0-9_-]+$/` to prevent path traversal.

```ts
import { loadConfig } from "@sunx/core";
import { AppConfig, appConfigSchema } from "./config.ts";

const loaded = await loadConfig({
  directory: "./config",
  environment: ["production", "eu-west"],
  env: { prefix: "APP_", coerce: true },
  schema: appConfigSchema,
  as: AppConfig,
});

console.log(loaded.sources);                  // absolute paths of loaded files
console.log(loaded.environment);              // ["production", "eu-west"]
console.log(loaded.values.http.port);         // number (fully typed)
console.log(loaded.config.get("http.port"));  // AppConfig instance
```

## Optional Files (`optional: true`) & Environment Overlay (`env` / `loadEnvConfig()`)

Container deployments often supply all settings via environment variables without shipping local config files.

- **Strict by default**: Missing directories or zero matching files throw `ConfigError` (`SWC2017`).
- **`optional: true`**: Allows missing directories or zero files, starting from `{}`.
- **`env: true | ConfigEnvOptions`**: Runs `loadEnvConfig()` and overlays it on top of files; enabling `env` automatically permits zero config files (combine with `optional: true` if `directory` itself may not exist).

### `ConfigEnvOptions` Reference

| Option | Default | Description |
|---|---|---|
| `prefix` | `""` | Read and strip only variables with this prefix (strongly recommended in production, e.g. `"APP_"`) |
| `separator` | `"__"` | Nested path delimiter (`APP_DATABASE__POOL__MAX` → `database.pool.max`); pass `""` to disable splitting |
| `lowercase` | `true` | Lowercase split key segments |
| `coerce` | `false` | Converts `"true"`/`"false"` to booleans and safe finite decimal numbers to `number` (keeps leading-zero strings like `"00123"` and unsafe integers as strings) |
| `source` | `process.env` | Custom environment map (ideal for unit tests) |
| `parseKey` | `undefined` | Custom key mapper `(key: string) => readonly string[] | undefined` called after stripping `prefix` |

`loadEnvConfig()` can also be called standalone:

```ts
import { loadEnvConfig } from "@sunx/core";

const envValues = loadEnvConfig({
  prefix: "APP_",
  separator: "__",
  lowercase: true,
  coerce: true,
  source: {
    APP_HTTP__PORT: "8080",
    APP_HTTP__DEBUG: "false",
    APP_ORDER__PREFIX: "0042", // leading-zero code stays string "0042"
    UNRELATED_VAR: "ignored",
  },
});
// Result: { http: { port: 8080, debug: false }, order: { prefix: "0042" } }
```

:::info Prototype Pollution Protection

Any occurrence of `"__proto__"`, `"prototype"`, or `"constructor"` at any depth across config files, env keys, or schema outputs is immediately rejected with `ConfigError` (`SWC2017`).

:::

## Startup `schema` Validation

`loadConfig({ schema })` runs **after all files and environment variables have been merged** and supports two zero-dependency shapes:

1. **Standard Schema v1**: Pass **Zod**, **Valibot**, **ArkType**, or any Standard Schema v1 validator directly.
2. **Validator function**: `(value: unknown) => Output | void | Promise<Output | void>` (sync or async).

Whenever the validator returns a plain object (e.g. Zod applying `.default(...)` and `z.coerce.number()`), that object becomes the final `loaded.values` and `loaded.config.values`. Failures aggregate every issue path into a single `ConfigError` (`SWC2017`):

```text
ConfigError: Configuration validation failed: database.url: database.url must be a valid connection URL; http.port: Too big: expected number to be <=65535
```

## Wiring into Applications & `forRootAsync()`

Both patterns automatically bind `Config` and `AppConfig` globally for every module:

- **Managed loading**: Pass `ConfigLoadOptions` (including `schema` and `as: AppConfig`) directly to `createApp(RootModule, { config: { ... } })` or `HttpFactory.create(RootModule, { config: { ... } })`.
- **Preloaded sharing (recommended for production)**: Call `const { config } = await loadConfig({ ..., schema: appConfigSchema, as: AppConfig })` in `src/main.ts`, initialize `StructuredLogger` from `config.values`, then pass `config` to `HttpFactory.create(RootModule, { logger, config })` to avoid reading files twice.

Infrastructure modules consume `AppConfig` cleanly through `forRootAsync({ inject: [AppConfig], useFactory })`:

```ts
import { defineModule } from "@sunx/core";
import { CacheModule } from "@sunx/cache";
import { HttpModule } from "@sunx/http";
import { AppConfig } from "./config.ts";
import { OrdersModule } from "./modules/orders/module.ts";

export const RootModule = defineModule({
  name: "RootModule",
  imports: [
    OrdersModule,
    CacheModule.forRootAsync({
      inject: [AppConfig],
      useFactory: (config: AppConfig) => ({
        local: {
          maxEntries: 10_000,
          defaultTtl: 60_000,
        },
        namespace: config.values.app.name,
      }),
    }),
    HttpModule.forRootAsync({
      inject: [AppConfig],
      useFactory: (config: AppConfig) => ({
        prefix: config.values.http.prefix,
        timeout: config.values.http.timeoutMs,
        server: {
          hostname: config.values.http.hostname,
          port: config.values.http.port,
        },
      }),
    }),
  ],
});
```

### Complete Example: Environment Overlay, Validation, and Typed Injection

Save as `demo-config.ts` and run `APP_HTTP__PORT=9090 bun run demo-config.ts`:

```ts
// demo-config.ts
import { Config, createApp, defineModule, Injectable, loadConfig } from "@sunx/core";

interface DemoValues {
  readonly http: {
    readonly host: string;
    readonly port: number;
  };
}

class DemoConfig extends Config<DemoValues> {}

const loaded = await loadConfig({
  directory: "./config",
  optional: true, // Boots even with no config directory or files
  env: {
    prefix: "APP_",
    separator: "__",
    coerce: true, // Coerces "9090" to number 9090
  },
  schema: (raw): DemoValues => {
    const http = (raw as { http?: { host?: string; port?: number } }).http ?? {};
    const port = http.port ?? 3000;
    if (typeof port !== "number" || port < 1 || port > 65535) {
      throw new Error("http.port must be an integer between 1 and 65535");
    }
    return {
      http: { host: http.host ?? "127.0.0.1", port },
    };
  },
  as: DemoConfig,
});

@Injectable(DemoConfig)
class BannerService {
  constructor(private readonly config: DemoConfig) {}
  print() {
    const { host, port } = this.config.values.http;
    console.log(`Server will listen on http://${host}:${port}`);
  }
}

const app = createApp(defineModule({ name: "App", providers: [BannerService] }), {
  config: loaded.config,
});
await app.init();
app.get(BannerService).print(); // Prints http://127.0.0.1:9090 with APP_HTTP__PORT=9090
await app.close();
```

## Next Steps

- Learn about the core logger contract and child loggers: [Logging (Logger)](/en/guide/core/logger)
- Explore in-process events and graph diagnostics: [Event Bus (EventBus)](/en/guide/core/event-bus) · [Diagnostics & Error System](/en/guide/core/diagnostics)
- Review shared `forRootAsync` conventions across infrastructure packages: [Infrastructure Overview](/en/infra/overview)
