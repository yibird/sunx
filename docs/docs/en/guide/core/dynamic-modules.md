# Dynamic Modules

Static modules (`defineModule()` and `@Module()`) work best for fixed feature domains, whereas infrastructure modules (database pools, email, SMS, caches, third-party SDKs) usually need to be configured from **external options** or **resolved container providers such as `Config` / `AppConfig`**. `@sunxjs/core` supports idiomatic `forRoot()` / `forRootAsync()` APIs through the minimal `DynamicModule` contract and `AsyncModuleConfig` helper type.

For static module definitions and visibility rules, see [Module boundaries](/en/guide/core/modules-and-di). For typed config loading and validation, see [Configuration](/en/guide/core/configuration).

## The `DynamicModule` Contract

`DynamicModule` extends `ModuleDefinition` with a base `module` reference and an optional single-root guard `rootToken`:

```ts
export interface DynamicModule extends ModuleDefinition {
  /** Base module definition (defineModule object or @Module class; cannot be another DynamicModule) */
  readonly module: ModuleInput;
  /** Optional: allow only one distinct DynamicModule object to register this root token per app */
  readonly rootToken?: InjectionToken;
  readonly name?: string;
  readonly imports?: readonly ModuleInput[];
  readonly providers?: readonly ProviderLike[];
  readonly exports?: readonly ModuleExport[];
}
```

| Field | Type | Required | Merge & Validation Semantics |
| --- | --- | --- | --- |
| `module` | `ModuleInput` | Yes | Base module object or `@Module` class; nesting another `DynamicModule` throws `ModuleDefinitionError` |
| `rootToken` | `InjectionToken` | No | Single-root guard; invalid token or conflicting distinct registrations throw `ModuleDefinitionError` |
| `name` | `string` | No | Diagnostic label; falls back to the base `module`'s name when omitted |
| `imports` | `readonly ModuleInput[]` | No | Merged with base (`base.imports` followed by dynamic `imports`) |
| `providers` | `readonly ProviderLike[]` | No | Merged with base (`base.providers` followed by dynamic `providers`) |
| `exports` | `readonly ModuleExport[]` | No | Merged with base (`base.exports` followed by dynamic `exports`) |

:::tip Overriding the base module also matches dynamic instances

When using `createApp(RootModule, { moduleOverrides: [{ target: SmsBaseModule, replacement: FakeSmsModule }] })` or `@sunxjs/testing`'s `overrideModule()`, any `DynamicModule` whose `.module` points to `target` is replaced by `replacement` as well.

:::

## Object-Identity Deduplication & `rootToken` Protection

Two rules govern how dynamic modules behave across an application graph:

### 1. Deduplication uses object identity

`ModuleCompiler` caches compiled modules by object reference:

- **Same object imported multiple times**: compiled once; singletons are shared.
- **Separate `forRoot()` calls**: every invocation returns a **new object reference**, so the resulting module instances stay completely isolated (separate singletons, options, and visibility).

### 2. `rootToken` blocks accidental duplicate registrations

For infrastructure modules that should only be configured once per application (such as a shared `SmsModule`), attach `rootToken` to the returned `DynamicModule`:

- Importing the **same** configured constant (`const AppSmsModule = SmsModule.forRoot(...)`) in multiple modules hits the reference cache first and **safely shares** one instance.
- Calling `SmsModule.forRoot(...)` twice in different branches yields two distinct objects with the same `rootToken`, failing fast with `ModuleDefinitionError`:
  `Duplicate forRoot registration for <token>. Import the same configured module object instead.`

```ts
// ✅ Good: store the configured object once and import that exact reference everywhere
export const AppSmsModule = SmsModule.forRoot({
  apiKey: "sk_live_xxx",
  senderId: "SUNX",
});

// FeatureAModule and FeatureBModule import AppSmsModule → compiled once, shared client

// ❌ Bad (when rootToken is set): calling forRoot() twice in separate modules
// FeatureAModule: imports: [SmsModule.forRoot({ apiKey: "key-a", senderId: "A" })]
// FeatureBModule: imports: [SmsModule.forRoot({ apiKey: "key-b", senderId: "B" })]
// → app.init() throws ModuleDefinitionError: Duplicate forRoot registration ...
```

:::info When should you omit `rootToken`?

Omit `rootToken` only when a module is **intentionally multi-instance** (for example connecting to both a primary and read-replica client as completely isolated module graphs).

:::

## Step-by-Step Guide: Building `SmsModule` (`forRoot` / `forRootAsync`)

The following complete SDK client module demonstrates idiomatic `forRoot()` and `forRootAsync()` implementations.

### Step 1: Define options, typed tokens, and client contract

```ts
// src/modules/sms/sms.tokens.ts
import { createToken, type Disposable } from "@sunxjs/core";

export interface SmsOptions {
  readonly apiKey: string;
  readonly senderId: string;
  readonly endpoint?: string;
}

export interface SmsClient extends Disposable {
  send(phone: string, message: string): Promise<{ readonly messageId: string }>;
}

/** Internal single-root guard token preventing conflicting duplicate registrations */
export const SMS_ROOT = createToken("sms:root");
/** Internal options token (typically kept private to the module) */
export const SMS_OPTIONS = createToken<SmsOptions>("sms:options");
/** Public client token exported to consumers */
export const SMS_CLIENT = createToken<SmsClient>("sms:client");
```

### Step 2: Share the client factory provider

Extract `SMS_CLIENT` creation into a single `provideFactory()` so `forRoot()` and `forRootAsync()` share identical wiring and cleanup:

```ts
// src/modules/sms/sms.client.ts
import { LOGGER, provideFactory, type Logger } from "@sunxjs/core";
import { SMS_CLIENT, SMS_OPTIONS, type SmsClient, type SmsOptions } from "./sms.tokens.ts";

function normalizeOptions(options: SmsOptions): Required<SmsOptions> {
  if (!options.apiKey.trim()) {
    throw new Error("SmsModule requires a non-empty apiKey.");
  }
  return {
    apiKey: options.apiKey,
    senderId: options.senderId,
    endpoint: options.endpoint ?? "https://sms.example.com/v1/send",
  };
}

export const smsClientProvider = provideFactory({
  provide: SMS_CLIENT,
  inject: [SMS_OPTIONS, LOGGER],
  useFactory: async (rawOptions: SmsOptions, logger: Logger): Promise<SmsClient> => {
    const cfg = normalizeOptions(rawOptions);
    const controller = new AbortController();

    return {
      async send(phone: string, message: string) {
        logger.debug("Sending SMS", { senderId: cfg.senderId, phone });
        const res = await fetch(cfg.endpoint, {
          method: "POST",
          signal: controller.signal,
          headers: {
            "content-type": "application/json",
            authorization: `Bearer ${cfg.apiKey}`,
          },
          body: JSON.stringify({ from: cfg.senderId, to: phone, text: message }),
        });
        if (!res.ok) throw new Error(`SMS gateway returned ${res.status}`);
        return (await res.json()) as { readonly messageId: string };
      },
      dispose() {
        // Automatically aborts in-flight requests on close or startup rollback
        controller.abort();
      },
    };
  },
});
```

### Step 3: Implement `forRoot()` and `forRootAsync()`

`AsyncModuleConfig<Options, D>` is the shared contract used across Sunx infrastructure packages:

```ts
export interface AsyncModuleConfig<Options, D extends readonly ProviderDependency[] = readonly []> {
  /** Modules exporting the dependencies injected into useFactory */
  readonly imports?: readonly ModuleInput[];
  /** Positional dependency tokens (supports { token, optional: true }) */
  readonly inject?: D;
  /** Sync or async options factory; parameter types are inferred from D */
  readonly useFactory: (...dependencies: ResolvedDependencies<D>) => Options | Promise<Options>;
}
```

Complete module implementation:

```ts
// src/modules/sms/sms.module.ts
import {
  defineModule,
  type AsyncModuleConfig,
  type DynamicModule,
  type ProviderDependency,
} from "@sunxjs/core";
import { smsClientProvider } from "./sms.client.ts";
import { SMS_CLIENT, SMS_OPTIONS, SMS_ROOT, type SmsOptions } from "./sms.tokens.ts";

/** Base definition holds the module name and any static shared providers/exports */
const SmsBaseModule = defineModule({
  name: "SmsModule",
});

export const SmsModule = {
  /** Synchronous static configuration for tests or pre-loaded options */
  forRoot(options: SmsOptions): DynamicModule {
    return {
      module: SmsBaseModule,
      rootToken: SMS_ROOT,
      providers: [
        // External plain options object bound with useValue
        { provide: SMS_OPTIONS, useValue: options },
        smsClientProvider,
      ],
      exports: [SMS_CLIENT],
    };
  },

  /** Async configuration that injects AppConfig / Config or imported module providers */
  forRootAsync<const D extends readonly ProviderDependency[] = readonly []>(
    options: AsyncModuleConfig<SmsOptions, D>,
  ): DynamicModule {
    return {
      module: SmsBaseModule,
      rootToken: SMS_ROOT,
      imports: options.imports ?? [],
      providers: [
        {
          provide: SMS_OPTIONS,
          inject: options.inject ?? [],
          useFactory: options.useFactory,
        },
        smsClientProvider,
      ],
      exports: [SMS_CLIENT],
    };
  },
} as const;
```

### Step 4: Integrate with Typed `AppConfig` (`Config` Subclass)

When an app registers `AppConfig extends Config<AppConfigValues>` via `createApp(..., { config })`, it becomes a built-in global token visible in every module — so `forRootAsync()` needs no extra `imports` entry for config and gets end-to-end type inference:

```ts
// src/app.module.ts
import { Config, createApp, defineModule, Injectable } from "@sunxjs/core";
import { z } from "zod";
import { SMS_CLIENT, SmsModule, type SmsClient } from "./modules/sms/index.ts";

const envSchema = z.object({
  sms: z.object({
    apiKey: z.string().min(1),
    senderId: z.string().default("SUNX"),
  }),
});

export class AppConfig extends Config<z.infer<typeof envSchema>> {}

// Store as a module-level constant so every importer shares the exact same dynamic module instance
export const AppSmsModule = SmsModule.forRootAsync({
  inject: [AppConfig],
  // config is inferred as AppConfig automatically
  useFactory: (config) => ({
    apiKey: config.values.sms.apiKey,
    senderId: config.values.sms.senderId,
  }),
});

@Injectable(SMS_CLIENT)
class AuthNotifier {
  constructor(private readonly sms: SmsClient) {}

  sendOtp(phone: string, code: string) {
    return this.sms.send(phone, `Your code is ${code}`);
  }
}

export const RootModule = defineModule({
  name: "RootModule",
  imports: [AppSmsModule],
  providers: [AuthNotifier],
});

const app = createApp(RootModule, {
  config: {
    schema: envSchema,
    as: AppConfig,
    // Maps APP_SMS__API_KEY / APP_SMS__SENDER_ID -> { sms: { apiKey, senderId } }
    env: {
      prefix: "APP_",
      separator: "__",
      lowercase: true,
      coerce: true,
    },
  },
});

await app.init();
```

:::tip Object vs class style

Writing `SmsModule` as a plain `const` object or as a class with `static forRoot()` / `static forRootAsync()` methods is completely equivalent at runtime and in TypeScript. Keep internal helpers and `SMS_OPTIONS` private, and list only consumer-facing tokens (such as `SMS_CLIENT`) in `exports`.

:::

## Next Steps

- Load and validate multi-environment typed config: [Configuration](/en/guide/core/configuration)
- Review module visibility, whole-module re-exporting, and dependency precedence: [Module boundaries](/en/guide/core/modules-and-di)
- Dive deeper into async factories and startup rollback: [Async providers](/en/guide/core/async-providers)
