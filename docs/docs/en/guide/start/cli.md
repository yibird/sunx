# CLI & Scaffolding

`@sunxjs/cli` is a **zero-runtime-dependency** CLI for creating new Sunx projects, generating Feature-First modules, running the dev server, and bundling or compiling standalone executables.

## Create a New Project

Run directly with `bunx` — no global install required:

```bash
bunx @sunxjs/cli new my-app
cd my-app
bun run dev
```

This creates `my-app/`, writes the starter files, runs `git init` (unless you are already inside a Git repository or pass `--skip-git`), and installs dependencies with Bun.

### Common Options

```bash
# Scoped package name (writes to ./shop with name "@acme/shop")
bunx @sunxjs/cli new @acme/shop

# Enable @sunxjs/transform/preload (omit @Injectable annotations)
bunx @sunxjs/cli new my-app --transform

# Minimal starter (@sunxjs/core + @sunxjs/http only)
bunx @sunxjs/cli new my-api --template minimal

# Preview planned files without writing anything
bunx @sunxjs/cli new my-app --dry-run

# Pick a package manager, skip tests and git init
bunx @sunxjs/cli new my-app -p pnpm --skip-tests --skip-git
```

### Generated Layout (`standard` template)

```text
my-app/
├── sunx.config.ts
├── bunfig.toml
├── package.json
├── tsconfig.json
├── .gitignore
├── README.md
├── src/
│   ├── modules/
│   │   └── greetings/
│   │       ├── schemas.ts      # Zod request/response schemas
│   │       ├── repository.ts   # Private repository
│   │       ├── service.ts      # Domain service (exported)
│   │       ├── controller.ts   # HTTP controller
│   │       └── module.ts       # Module boundary definition
│   ├── app.module.ts           # RootModule
│   ├── app.ts                  # buildApp() factory shared by main.ts & tests
│   └── main.ts                 # Entrypoint with graceful shutdown hooks
└── test/
    └── app.e2e.test.ts         # Zero-port app.inject() e2e tests
```

## Project Commands

Generated projects include `@sunxjs/cli` in `devDependencies`, so you can run `sunx` (or `bunx sunx`) directly:

### Generate Code: `sunx generate` (alias `g`)

```bash
sunx g resource orders       # Creates src/modules/orders/{schemas,repository,service,controller,module}.ts + e2e test and registers OrdersModule in src/app.module.ts
sunx g service billing       # Generates a service
sunx g controller webhooks   # Generates an HTTP controller
sunx g repository cache      # Generates a repository
sunx g middleware request-id # Generates HTTP middleware
sunx g module admin          # Generates a module and registers it in src/app.module.ts
```

Flags: `--path <dir>`, `--[no-]flat`, `--[no-]spec`, `--[no-]transform`, `--skip-import`, `--dry-run` (`-d`), `--config` (`-c`).

### Start, Build, and Info

```bash
sunx dev                     # Alias for sunx start --watch
sunx start --port 8080       # Runs the entrypoint directly with Bun
sunx start --watch --debug   # Watch mode with Bun inspector
sunx start --env-file .env.local -- --seed

sunx build                   # Bundles with Bun.build into dist/
sunx build --minify          # Minifies whitespace/syntax (keeps class names)
sunx build --aot --trim      # Compiles a Bun 1.5 AOT native machine-code binary and strips unused exports
sunx build --compile --minify --bytecode  # Compiles a bytecode standalone binary
sunx info                    # Prints OS, Bun, CLI, and installed @sunxjs/* versions
```

## Configuration: `sunx.config.ts`

```ts
import { defineConfig } from "@sunxjs/cli";

export default defineConfig({
  sourceRoot: "src",
  entryFile: "main",
  transform: false,
  generate: {
    flat: false,
    spec: true,
  },
  start: {
    port: 3000,
    envFile: [".env.local"],
  },
  build: {
    outdir: "dist",
    sourcemap: "linked",
    assets: ["public"],
    // aot: true,  // Bun 1.5 AOT native compilation (implies compile: true; mutually exclusive with bytecode)
    // trim: true, // Strips unused exports prior to standalone compilation
  },
});
```

CLI flags always take precedence over `sunx.config.ts`. Mistyped commands, options, schematics, and enum choices include closest-match suggestions.
