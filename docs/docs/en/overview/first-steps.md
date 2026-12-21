# First steps

This guide walks you through building and running your first Sunx HTTP application with `@sunxjs/core` and `@sunxjs/http`, followed by a zero-port end-to-end test.

## Prerequisites

Sunx is built for the Bun runtime. Make sure your environment meets these requirements:

- **Bun `>= 1.5.0`**: verify with `bun --version`.
- **TC39 Stage 3 standard decorators**: Sunx uses standard decorators exclusively — **no** `experimentalDecorators`, `emitDecoratorMetadata`, or `reflect-metadata`.

:::info Decorators and tsconfig.json

If your `tsconfig.json` still enables `"experimentalDecorators": true` or `"emitDecoratorMetadata": true`, remove them or set them to `false` to avoid signature mismatches with standard decorators.

:::

## Create a project

### Option 1: Scaffold with the CLI (recommended)

```bash
# Interactively scaffold a Sunx project with layout, scripts, and tests
bunx @sunxjs/cli new cats-api
cd cats-api
bun run dev
```

See [CLI scaffolding](/en/guide/start/cli) for options such as `--template minimal`, `--transform`, and the `sunx generate` command.

### Option 2: Manual setup

If you prefer assembling a minimal project from scratch:

```bash
mkdir cats-api && cd cats-api
bun init -y
# Install the core DI kernel and HTTP adapter
bun add @sunxjs/core @sunxjs/http
```

## Four core files

Below is a minimal runnable Sunx application split into a service, a controller, a root module, and an entry point `src/main.ts`.

### 1. `src/app.service.ts`

Services hold business logic. When build-time Transform is not enabled, even classes with zero constructor dependencies must carry `@Injectable()` to explicitly declare an empty dependency list:

```ts
// src/app.service.ts
import { Injectable } from "@sunxjs/core";

// @Injectable() is required even with zero dependencies to declare an empty dependency list
@Injectable()
export class AppService {
  getHello(): string {
    return "Hello World!";
  }
}
```

### 2. `src/app.controller.ts`

Controllers are standard DI providers. Declare dependencies with `@Injectable(AppService)` in constructor parameter order, then attach routes with `@Controller("/")` and `@Get("/")`:

```ts
// src/app.controller.ts
import { Injectable } from "@sunxjs/core";
import { Controller, Get } from "@sunxjs/http";
import { AppService } from "./app.service.ts";

// @Injectable(...) arguments must match the constructor parameter order
@Injectable(AppService)
@Controller("/")
export class AppController {
  constructor(private readonly appService: AppService) {}

  // Returning a string is normalized to text/plain; charset=utf-8 with status 200
  @Get("/")
  getHello(): string {
    return this.appService.getHello();
  }
}
```

:::tip How `@Controller` classes are registered

In Sunx, controllers live directly in a module's `providers` array. `HttpModule.forRoot()` automatically discovers and compiles classes carrying `@Controller` metadata — no separate `controllers` array is required. See [Controllers](/en/overview/controllers) for full routing details.

:::

### 3. `src/app.module.ts`

The root module imports `HttpModule.forRoot()` and registers both the service and controller in `providers`:

```ts
// src/app.module.ts
import { Module } from "@sunxjs/core";
import { HttpModule } from "@sunxjs/http";
import { AppController } from "./app.controller.ts";
import { AppService } from "./app.service.ts";

@Module({
  // Enable HTTP support with defaults and auto-discover registered controllers
  imports: [HttpModule.forRoot()],
  // Services and controllers are registered together as providers
  providers: [AppService, AppController],
})
export class AppModule {}
```

### 4. `src/main.ts`

Sunx supports two bootstrap styles: one-call `serve()`, and explicit lifecycle control via `HttpFactory.create()`.

```ts
// src/main.ts — Style A: one-call startup
import { serve } from "@sunxjs/http";
import { AppModule } from "./app.module.ts";

// Creates the container, initializes singletons, and listens; signals: true hooks SIGINT/SIGTERM
const server = await serve(AppModule, { port: 3000, signals: true });
console.log(`Listening on ${server.url}`);
```

```ts
// src/main.ts — Style B: explicit lifecycle control
import { HttpFactory } from "@sunxjs/http";
import { AppModule } from "./app.module.ts";

// Build and initialize the application without binding a port yet
const app = await HttpFactory.create(AppModule);
// Register SIGINT / SIGTERM shutdown hooks (also accepts signals and onAfterClose)
app.enableShutdownHooks();
// You can call app.use(...) here to attach extra global middleware before listen()
const server = await app.listen(3000);
console.log(`Listening on ${server.url}`);
```

| Bootstrap API | Return value | Best suited for |
| --- | --- | --- |
| `serve(AppModule, { port, signals?, application? })` | `ListeningHttpServer` | Minimal scripts and quick prototypes where one call initializes and listens |
| `HttpFactory.create(AppModule, options?)` | `HttpApp` | Calling `app.use()` before `listen()`, customizing `enableShutdownHooks()`, or driving `app.inject()` in tests |

## Run the application

Start the server using Bun's built-in file watcher during development:

```bash
bun --watch src/main.ts
```

Open `http://localhost:3000/` to see `Hello World!`.

## Write a zero-port test

With `@sunxjs/testing`, you can exercise the full DI container and HTTP middleware pipeline without binding a TCP port:

```bash
bun add -d @sunxjs/testing
```

```ts
// test/app.test.ts
import { expect, test } from "bun:test";
import { request, Test } from "@sunxjs/testing";
import { AppModule } from "../src/app.module.ts";

test("GET / returns Hello World!", async () => {
  // await using automatically calls app.close() when the test finishes
  await using app = await Test.createTestingModule({ imports: [AppModule] }).compile();
  // request(app) dispatches in-memory without opening any socket
  const res = await request(app).get("/").expect(200);
  expect(res.text).toBe("Hello World!");
});
```

Run `bun test` to verify. See [Testing & Contract Verification](/en/reference/testing) for `overrideProvider`, virtual clocks, and event recorders.

## Next steps

- [Controllers](/en/overview/controllers): route decorators, input access, response normalization, and `defineController`.
- [Providers](/en/overview/providers): three dependency declaration modes, typed tokens, and provider recipes.
- [Modules](/en/overview/modules): encapsulation boundaries, `@Module` vs `defineModule`, and dynamic modules.
- [Middleware](/en/overview/middleware): onion pipeline, all 4 input forms, typed state, and 7 built-in middlewares.
