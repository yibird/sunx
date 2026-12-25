# Quick Start & Module Wiring (`@sunxjs/openapi`)

`@sunxjs/openapi` generates **OpenAPI 3.1 / 3.2** specifications directly from `@sunxjs/http` route validation schemas (Zod, Valibot, ArkType, TypeBox, or custom `SchemaAdapter`), paired with pluggable Scalar / Swagger UI renderers and an offline CLI.

- **Single Source of Truth**: Request parameters and bodies are derived straight from runtime `@sunxjs/http` schemas; responses document defaults, automatic `400 ValidationError`, and explicit `@ApiResponse` without adding runtime response validation overhead.
- **Response-map contracts**: Under route-level `responseMode: "validate"`, the handler type selects the schema matching its fixed route status, or POST 201 / other methods 200. A documented 400 schema is not a successful handler alternative. If the status or mapped schema is not statically known, the handler result remains broad.
- **Standard `DynamicModule` Wiring**: `OpenApiModule.forRoot()` and `OpenApiModule.forRootAsync()` return a standard `@sunxjs/core` `DynamicModule` that drops directly into `imports`.

## Match the actual response

If a route validates input and declares a business response schema for 400, the generator uses `anyOf` to document both that schema and `ValidationError`. An explicit 400 in `@ApiResponse` overrides both.

A route's `response` schema contributes to the generated document. Automatic 204, 205 and 304 responses omit `content`; explicit `ApiResponse` declarations cannot attach a body schema to them. If an `ErrorFilter` changes the 400 envelope or a handler returns a download as a raw `Response`, declare the error schema or media type with `ApiResponse`. Neither can be inferred from arbitrary code.

For a runnable authentication and file transfer example, see `evaluation/http/users.ts` in the repository. Follow the setup in `evaluation/http/REPORT.md`, then run `bun test --cwd evaluation/http ./users.test.ts` to compare the OpenAPI document with injection and loopback HTTP responses.

## 1. Zero-Boilerplate Setup (`OpenApiModule.forRoot`)

When `controllers` and `modules` are omitted (and `autoDiscover` is not `false`), `OpenApiModule` automatically discovers every `@Controller` in the application graph during `app.init()` via `MODULES.classProviders()` (excluding its own docs controller):

```ts
import { createApp, defineModule } from "@sunxjs/core";
import { HttpModule } from "@sunxjs/http";
import { OpenApiExplorer, OpenApiModule } from "@sunxjs/openapi";
import { ScalarRenderer } from "@sunxjs/openapi/scalar";
import { UsersModule } from "./modules/users/module.ts";
import { OrdersModule } from "./modules/orders/module.ts";

const app = createApp(
  defineModule({
    name: "RootModule",
    imports: [
      UsersModule,
      OrdersModule,
      HttpModule.forRoot({
        prefix: "/api/v1",
        server: { port: 3000 },
      }),
      OpenApiModule.forRoot({
        title: "Commerce API",
        version: "1.4.0",
        prefix: "/api/v1",                      // Aligns with HttpModule.prefix
        path: "/docs",                          // UI page mount path (default "/docs")
        jsonPath: "/openapi.json",              // JSON spec path (default "/openapi.json")
        renderer: new ScalarRenderer({ assets: "cdn" }), // Omit renderer for JSON-only mode
      }),
    ],
  }),
);

await app.init();
await app.start();
const explorer = app.get(OpenApiExplorer);
// GET /api/v1/openapi.json & GET /api/v1/docs
```

If your `HttpModule` uses explicit `modules` scoping, include the `openApi` dynamic module alongside your feature modules:

```ts
const openApi = OpenApiModule.forRoot({
  title: "Commerce API",
  version: "1.4.0",
  modules: [UsersModule, OrdersModule],
});

HttpModule.forRoot({ modules: [UsersModule, OrdersModule, openApi], server: { port: 3000 } });
```

## 2. Async Configuration (`OpenApiModule.forRootAsync`)

```ts
OpenApiModule.forRootAsync({
  path: "/docs",
  jsonPath: "/openapi.json",
  renderer: new ScalarRenderer(),
  inject: [Config],
  useFactory: async (config: Config<AppConfig>) => ({
    title: config.get("app.name"),
    version: config.get("app.version"),
    prefix: config.get("http.prefix"),
    authorize: (req) => req.headers.get("x-docs-token") === config.get("docs.token"),
  }),
});
```

## 3. `OpenApiOptions` Reference

| Option | Type | Default | Description |
|---|---|---|---|
| `title` / `version` | `string` | **Required** | `info.title` & `info.version` |
| `specVersion` | `"3.1.0" \| "3.2.0"` | `"3.1.0"` | Target OpenAPI spec version |
| `prefix` | `string` | Matches `HttpServer.prefix` or none | Global route prefix |
| `path` / `jsonPath` | `string` | `"/docs"` / `"/openapi.json"` | UI page mount & JSON spec paths |
| `controllers` / `modules` | Arrays | `[]` | Explicit controller classes or module subgraphs |
| `recursive` | `boolean` | `true` | Recursively traverse nested `imports` when `modules` is provided |
| `autoDiscover` | `boolean` | `true` when `controllers`/`modules` omitted | Discover all `@Controller` providers in the app graph |
| `renderer` | `DocsRenderer` | `undefined` (JSON only) | `ScalarRenderer`, `SwaggerRenderer`, or custom renderer |
| `authorize` | `DocsAuthorize` | `undefined` (public) | Access gate for JSON, page HTML, and assets |
| `securitySchemes` / `security` | Objects / Array | — | Security scheme definitions & document default security |
| `contribute` | `readonly DocumentContributor[]` | `[]` | Sync/async external fragments & `DocumentSource` instances |

## Chapters

- [Decorators & Media Types](./decorators-and-schemas)
- [Security, Tag Groups & Contributors](./security-tags-and-contributors)
- [Interactive UI Renderers](./renderers)
- [Standalone Export, YAML & CLI](./standalone-and-cli)
