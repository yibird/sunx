# Auto DI (Transform)

Earlier guides declared constructor dependencies explicitly via `@Injectable(DepA, DepB)` or `static inject = [DepA, DepB]`. That approach requires zero build tooling, but once an application grows to a hundred services, repositories, and controllers, repeating every dependency list twice (once in the constructor signature and once in `@Injectable(...)`) becomes tedious.

`@sunxjs/transform` is Sunx's **optional load-time / build-time AST plugin**. Powered by the Rust-based **`oxc-parser`**, it analyzes TypeScript constructors and emits static metadata that `@sunxjs/core` consumes directly — with **zero `reflect-metadata`, zero `experimentalDecorators`, and zero runtime dependency on `@sunxjs/transform` or OXC in built production bundles**.

## Transform Pipeline: Before and After

When Bun loads `.ts` / `.tsx` files or runs `Bun.build`, `@sunxjs/transform` scans top-level named class declarations (automatically skipping `node_modules`, `.d.ts` files, and files that do not even contain the `class` keyword).

### Source TypeScript Before Transform

```ts
import { createToken, LOGGER, type Injected } from "@sunxjs/core";
import { AppConfig } from "./config.ts";
import { OrderRepository } from "./repository.ts";

export const TAX_RATE = createToken<number>("orders:taxRate");

export class OrderService {
  constructor(
    private readonly repo: OrderRepository,
    private readonly logger: Injected<typeof LOGGER>,
    private readonly config: AppConfig,
    private readonly taxRate: Injected<typeof TAX_RATE>,
  ) {}
}
```

### Metadata Emitted After the Class (`v1` Protocol)

```ts
if (globalThis.Object.isExtensible(OrderService))
  globalThis.Object.defineProperty(OrderService, globalThis.Symbol.for("sunx:deps"), {
    configurable: true,
    value: () => ({
      version: 1,
      dependencies: [
        { kind: "token", index: 0, token: OrderRepository },
        { kind: "token", index: 1, token: LOGGER },
        { kind: "token", index: 2, token: AppConfig },
        { kind: "token", index: 3, token: TAX_RATE },
      ],
    }),
  });
```

Three subtle engineering choices make this rock-solid:

- **Lazy thunk evaluation**: `value` is a closure rather than an eagerly evaluated array, so **forward references to classes or tokens declared later in the same file** work without JavaScript TDZ errors.
- **Safe around non-DI classes**: `Object.isExtensible(Cls)` prevents throwing on frozen utility classes during module load.
- **Zero OXC in Core**: `@sunxjs/core` only reads `Symbol.for("sunx:deps")` and never imports `oxc-parser`.

## Installation & Setup

Install `@sunxjs/transform` as a `devDependency`:

```bash
bun add -d @sunxjs/transform
```

### Option 1: Development & Tests via `bunfig.toml` Preload

Create or update `bunfig.toml` at your project root:

```toml
# Active when running source files directly (`bun run src/main.ts`)
preload = ["@sunxjs/transform/preload"]

# Important: Bun requires `bun test` preloads to be declared separately under [test]!
[test]
preload = ["@sunxjs/transform/preload"]
```

:::warning Don't forget `[test]` preload!

Bun does **not** automatically apply top-level `preload` entries to `bun test`. If you omit `[test] preload = ["@sunxjs/transform/preload"]`, tests touching undecorated classes will throw `DependencyMetadataError`.

:::

You can also pass the preload flag on a single command:

```bash
bun --preload @sunxjs/transform/preload ./src/main.ts
```

### Option 2: Production Bundles with `createTransformPlugin()` in `Bun.build`

For production deployments, bake metadata into your compiled JavaScript bundle via `Bun.build`. **The output JavaScript needs no preload and no `@sunxjs/transform` package in your production container:**

```ts
// scripts/build.ts
import { createTransformPlugin } from "@sunxjs/transform";

const result = await Bun.build({
  entrypoints: ["./src/main.ts"],
  outdir: "./dist",
  target: "bun",
  plugins: [
    createTransformPlugin({
      // Optional regex filters matched against full file paths (`exclude` wins if both match)
      include: /[\\/]src[\\/]/,
      exclude: /\.spec\.ts$/,
    }),
  ],
});

if (!result.success) {
  for (const log of result.logs) console.error(log);
  process.exit(1);
}
```

Then run the compiled bundle directly:

```bash
bun run ./dist/main.js
```

:::info Programmatic `Bun.plugin(createTransformPlugin())` ordering

If you register the plugin imperatively with `Bun.plugin(createTransformPlugin())`, you must call it **before** dynamically importing your application modules (`await import("./app.ts")`), since static ES imports are hoisted before top-level code executes. For everyday development, `bunfig.toml` is much simpler.

:::

## Type-Safe Token Injection with `Injected<typeof TOKEN>`

One longstanding flaw of `reflect-metadata` is that it can only emit class constructors — injecting a `Symbol` token or interface forces redundant `@Inject(TOKEN)` decorators whose types can easily drift from the token.

`@sunxjs/core`'s `Injected<TToken>` helper type paired with `@sunxjs/transform` solves this cleanly:

- **In TypeScript**: `Injected<typeof LOGGER>` evaluates to `ResolvedToken<typeof LOGGER>` (i.e. `Logger`) and is **completely erased at compile time**.
- **In `@sunxjs/transform`**: the AST pass detects `Injected<typeof ...>` (and namespace-qualified `Core.Injected<typeof ...>`) and emits the referenced runtime expression as the DI token.

### All 4 Supported Forms

```ts
import * as Core from "@sunxjs/core";
import { createToken, EVENT_BUS, LOGGER, type Injected } from "@sunxjs/core";
import * as Repo from "./repositories.ts";
import * as Tokens from "./tokens.ts";

// 1. Same-file top-level const token (also supports destructured variables, functions, classes)
export const REGION = createToken<string>("app:region");

export class CheckoutService {
  constructor(
    // 2. Built-in tokens: automatically typed as Logger and EventBus
    private readonly logger: Injected<typeof LOGGER>,
    private readonly events: Injected<typeof EVENT_BUS>,

    // 3. Same-file token & namespace token (Core.Injected<typeof Tokens.DB_POOL> also works)
    private readonly region: Injected<typeof REGION>,
    private readonly db: Core.Injected<typeof Tokens.DB_POOL>,

    // 4. Namespace-qualified class reference (`import * as Repo from "..."`)
    private readonly orders: Repo.OrderRepository,
  ) {}
}
```

:::warning Value imports vs. `import type`

- Keep `Injected` as a type-only import (`import type { Injected }` or `type Injected`).
- Keep every injected **class** (`OrderRepository`, `AppConfig`, `Repo`) and **token** (`LOGGER`, `EVENT_BUS`, `Tokens`) as a **value import** — never `import type`. If a symbol is imported with `import type`, `@sunxjs/transform` intentionally ignores it and marks the parameter `unresolved`, causing `app.init()` to point straight at that parameter.

:::

## Explicit Limitations & Escape Hatches

`@sunxjs/transform` follows a strict rule: **never guess silently**. When a constructor parameter cannot map unambiguously to a runtime token, the plugin does **not** break module loading (so plain utility classes and custom `Error` subclasses continue to work untouched). Instead, it records an `unresolved` descriptor — and `@sunxjs/core` throws a detailed `DependencyMetadataError` **only if that class is actually registered as a Class Provider**.

| Unsupported Pattern | Why It Is Not Guessed | Recommended Escape Hatch |
|---|---|---|
| **TypeScript `interface`, `type` aliases, or `import type`** | Completely erased at runtime; multiple classes may implement the same interface | Define `createToken<MyInterface>("...")` + `Injected<typeof MY_TOKEN>`, or use `useFactory` / `static inject` |
| **Optional constructor params (`dep?: Dep`)** | Cannot safely infer whether `?` means DI optionality or a JS default argument | Use provider `inject: [{ token: Dep, optional: true }]` or `useFactory` |
| **Type parameters (`constructor(x: T)`) or parameterized generics (`Repo<Order>`)** | Type parameters vanish at runtime; distinct instantiations need distinct tokens | Create a typed token `ORDER_REPO = createToken<Repo<Order>>(...)` + `Injected<typeof ORDER_REPO>`, or `useFactory` |
| **Subclasses omitting `constructor` (`class Sub extends Base {}`)** | Single-file AST transform cannot reliably inspect cross-file superclass signatures; emitting `[]` would drop parent dependencies | Add an explicit `constructor(...) { super(...); }`, or declare `@Injectable(...)` / `static inject` / `useFactory` |
| **Rest params (`...args`) or destructured params (`{ repo }: Deps`)** | Parameters do not map 1-to-1 to positional DI tokens | Use a `FactoryProvider` (`useFactory` + `inject`) |
| **Anonymous/local/expression classes or classes inside `node_modules`** | No top-level named binding; third-party code is intentionally skipped | Register with `{ provide, useClass, inject: [...] }` or `useFactory` |

:::tip Mix and match freely: explicit declarations always win

Remember `@sunxjs/core`'s resolution precedence:

**Provider `inject` → `static inject` / `@Injectable(...)` → `@sunxjs/transform` metadata** (highest to lowest priority)

You can enable `@sunxjs/transform` globally across your codebase for clean constructor signatures while seamlessly falling back to `Injected<typeof TOKEN>`, `static inject`, or `useFactory` wherever an edge case appears.

:::

## Next Steps

- Review all provider kinds, module visibility rules, and `overrides`: [Modules & Dependency Injection](/en/guide/core/modules-and-di)
- Build high-throughput HTTP, SSE, WebSocket, and OpenAPI services: [HTTP Overview](/en/web/overview)
- Explore testing patterns and contract test suites: [Testing & Contract Verification](/en/reference/testing)
