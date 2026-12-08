# OpenAPI Documentation

`@sunx/openapi` generates deterministic **OpenAPI 3.1.0 and 3.2.0** specifications directly from the runtime validation schemas already declared on your `@sunx/http` routes, and serves pluggable interactive API documentation (**Scalar**, **Swagger UI**, or custom renderers) with `ETag` caching, unified `authorize` protection, and a zero-container CLI.

- **Single source of truth**: Request parameters and bodies are derived directly from your Standard Schema (Zod / ArkType) or `SchemaAdapter` (TypeBox / custom adapter) JSON Schema metadata. Responses are documented via explicit `@ApiResponse` decorators without adding runtime response-validation overhead.
- **No `@sunx/transform` preload needed for generation**: Standalone programmatic generation and the CLI inspect class metadata statically without starting a DI container or HTTP server.

## Module Integration: `forRoot` and `forRootAsync`

### Direct `DynamicModule` Import (App-Wide Auto-Discovery)

`OpenApiModule.forRoot()` returns an `OpenApiSetup` that directly implements `@sunx/core`'s `DynamicModule` contract, so you drop it straight into your root module's `imports`. When `controllers` and `modules` are omitted (and `autoDiscover` is not `false`), it automatically discovers **every `@Controller` in the application graph** during `app.init()` via `MODULES.classProviders()` (excluding its own docs controller), mirroring `HttpModule.forRoot()`:

```ts
import { defineModule } from "@sunx/core";
import { HttpFactory, HttpModule } from "@sunx/http";
import { OpenApiModule } from "@sunx/openapi";
import { ScalarRenderer } from "@sunx/openapi/scalar";

const API_PREFIX = "/api/v1";

const rootModule = defineModule({
  name: "Root",
  imports: [
    usersModule,
    ordersModule,
    HttpModule.forRoot({
      prefix: API_PREFIX,
      server: { port: 3000 },
    }),
    OpenApiModule.forRoot({
      title: "Payments API",
      version: "1.4.0",
      description: "Core billing and user management service",
      prefix: API_PREFIX, // Aligned with HttpModuleOptions.prefix
      specVersion: "3.1.0", // Or "3.2.0"
      path: "/docs",
      jsonPath: "/openapi.json",
      renderer: new ScalarRenderer({ assets: "cdn", theme: "purple" }),
    }),
  ],
});

const app = await HttpFactory.create(rootModule);
const server = await app.listen();
// JSON spec:      GET http://localhost:3000/api/v1/openapi.json
// Interactive UI: GET http://localhost:3000/api/v1/docs
```

### Recursive `modules` Scanning and `prefix` Alignment

| Option | Type | Default | Description |
| --- | --- | --- | --- |
| `title` / `version` | `string` (required) | — | OpenAPI `info.title` and `info.version` |
| `description` / `servers` | `string` / `ServerObject[]` | `undefined` | API description and server base URLs |
| `specVersion` | `"3.1.0" \| "3.2.0"` | `"3.1.0"` | Target OpenAPI spec version (`3.2.0` emits native `TagObject.parent` hierarchies) |
| `prefix` | `string` | `undefined` | Global route prefix (e.g. `"/api/v1"`), normalized and prepended to generated paths and mount collision checks |
| `modules` | `readonly ModuleInput[]` | `undefined` | Restricts scanning to these modules and their subgraphs (`defineModule`, `@Module` classes, `DynamicModule`) |
| `recursive` | `boolean` | `true` | Recursively traverses nested `imports` when `modules` is provided (with deduplication and cycle protection) |
| `controllers` | `readonly OpenApiControllerInput[]` | `undefined` | Explicit controller classes or `{ controller, module? }` entries; safely merged and deduplicated with `modules` |
| `autoDiscover` | `boolean` | `true` when `controllers` and `modules` are omitted | Scans all `@Controller` class Providers across the app graph |
| `path` / `jsonPath` | `string` | `"/docs"` / `"/openapi.json"` | Mount paths for interactive HTML docs and JSON spec |
| `renderer` | `DocsRenderer` | `undefined` | Interactive UI renderer; omit to serve JSON only |
| `authorize` | `DocsAuthorize` | `undefined` | Access-control hook guarding JSON, HTML page, and all static assets |
| `security` / `securitySchemes` | `SecurityRequirement[]` / `Record<string, SecuritySchemeObject>` | `undefined` | Document-level default security and scheme definitions |
| `tagGroups` | `readonly TagGroup[]` | `[]` | Tag groups (emits `x-tagGroups` in 3.1, `TagObject.parent` in 3.2) |
| `contribute` | `readonly DocumentContributor[]` | `[]` | External fragments, sync/async functions, or `DocumentSource` instances |

:::info Backward-Compatible Explicit Wiring

`OpenApiSetup` still exposes `.module` and `.controllers`. If your `HttpModule` uses explicit `controllers` mode, append `...openApi.controllers` to `HttpModule.forRoot({ controllers: [..., ...openApi.controllers] })`.

:::

### Async Configuration: `OpenApiModule.forRootAsync`

When title, version, API prefix, auth secrets, or document contributors come from configuration or DI services, use `OpenApiModule.forRootAsync` (built on Core's `AsyncModuleConfig`):

```ts
import { OpenApiModule } from "@sunx/openapi";
import { ScalarRenderer } from "@sunx/openapi/scalar";
import { AppConfig } from "./config.ts";

OpenApiModule.forRootAsync({
  inject: [AppConfig],
  path: "/docs",
  jsonPath: "/openapi.json",
  renderer: new ScalarRenderer({ assets: "cdn" }),
  useFactory: (config: AppConfig) => ({
    title: config.values.service.name,
    version: config.values.service.version,
    prefix: config.values.http.prefix,
    authorize: (req) => req.headers.get("x-docs-token") === config.values.docs.token,
    contribute: [new ExternalAuthDocs(config)],
  }),
});
```

The document is generated during `app.init()`. Non-fatal generation warnings (such as a validator without JSON Schema export or ungrouped tags) are readable on `app.get(OpenApiExplorer).warnings` and logged once during `onApplicationBootstrap` via Core Logger (`package: "openapi"`, `event: "openapi.warning"`).

## Next Steps

- Document routes, responses, security, and automatic request body media types: [Decorators & Content Types](/en/openapi/decorators-and-schemas)
- Configure Scalar / Swagger UI, auth protection, `contribute`, and CLI export: [Renderers, Auth & CLI Export](/en/openapi/renderers-and-cli)
