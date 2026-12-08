# Renderers, Auth & CLI Export

## Built-In Renderers: `ScalarRenderer` & `SwaggerRenderer`

Both built-in renderers default to **`assets: "package"` self-hosted same-origin mode** (no third-party CDN traffic, with Scalar remote fonts disabled and Swagger's external `validatorUrl` set to `null`). You can also choose zero-install `assets: "cdn"` or pass custom asset URLs `{ scripts, styles?, favicon? }`.

### Scalar (`@sunx/openapi/scalar`)

```ts
import { ScalarRenderer } from "@sunx/openapi/scalar";

// Self-hosted (default): install optional peer `bun add @scalar/api-reference`
const selfHostedScalar = new ScalarRenderer({
  theme: "deepSpace", // 12 built-in themes: "default", "moon", "purple", "deepSpace", etc.
  layout: "modern",   // "modern" | "classic"
  darkMode: true,
  persistAuth: true,
  documentDownloadType: "both", // "json" | "yaml" | "both" | "none"
});

// Zero-install CDN mode
const cdnScalar = new ScalarRenderer({
  assets: "cdn",
});
```

### Swagger UI (`@sunx/openapi/swagger`)

```ts
import { SwaggerRenderer } from "@sunx/openapi/swagger";

// Self-hosted (default): install optional peer `bun add swagger-ui-dist`
const swagger = new SwaggerRenderer({
  docExpansion: "list",       // "list" | "full" | "none"
  deepLinking: true,
  displayRequestDuration: true,
  filter: true,
  persistAuthorization: true,
  // validatorUrl defaults to null (external validation disabled)
});
```

### Custom Renderer Contract Verification

To build a custom `DocsRenderer` (implementing `page(document, options)` and `asset(name)` with helpers `renderShell`, `readDocument`, and `PackageAssets`), validate it with `@sunx/openapi/testing`:

```ts
import { verifyDocsRendererContract } from "@sunx/openapi/testing";

await verifyDocsRendererContract(new CustomRenderer(), {
  assets: ["app.css", "app.js"],
});
```

## Access Control, Middleware Detection & `ETag` / `304`

### Unified Protection: `authorize`

Docs endpoints are public by default. In production, configure `authorize` to guard `/openapi.json`, `/docs`, and every page asset uniformly:

- Return `true`: allows the request.
- Return a `Response`: sent verbatim (e.g. `401` or `302` login redirect).
- Return anything else (`false`): returns `404 Not Found` to avoid disclosing docs endpoints.

```ts
OpenApiModule.forRoot({
  title: "Internal API",
  version: "2.0.0",
  renderer: new ScalarRenderer(),
  authorize: async (request) => {
    const cookie = request.headers.get("cookie") ?? "";
    if (!cookie.includes("docs_session=")) {
      return new Response("Authentication required", { status: 401 });
    }
    return verifyDocsSession(cookie);
  },
});
```

:::warning Subresource Credentials With Self-Hosted Assets

When serving self-hosted JS/CSS under `assets: "package"`, browser subresource requests also pass through `authorize`. Prefer **cookies** or HTTP Basic Auth that browsers attach automatically to `<script>` and `<link>` requests rather than one-off custom headers.

:::

### Bypassing Global API Middleware: `isOpenApiDocsRoute`

Docs routes are regular HTTP routes and flow through global middleware. Use `isOpenApiDocsRoute(ctx.route)` to identify and exempt them in API auth or rate-limit middleware:

```ts
import { isOpenApiDocsRoute } from "@sunx/openapi";
import type { HttpContext, HttpNext } from "@sunx/http";

const apiAuthMiddleware = async (ctx: HttpContext, next: HttpNext) => {
  if (isOpenApiDocsRoute(ctx.route)) return next();
  // Enforce API authentication...
  return next();
};
```

### SHA-256 `ETag` and `304 Not Modified`

`OpenApiExplorer` precomputes SHA-256 `ETag` values (`"sha256-..."`) for both the serialized JSON spec and the cached HTML page, responding with `Cache-Control: no-cache`. Matching `If-None-Match` headers (including weak `W/` tags and `*`) return `304 Not Modified`. If a renderer throws (e.g. missing optional peer package), the page endpoint degrades gracefully to a sanitized `500` fallback page (with host filesystem paths redacted) while `/openapi.json` stays online.

## External Document Contributors (`contribute`)

Endpoints outside `@Controller` discovery (auth gateways, legacy proxies, plugin routes) can merge into the final spec via `contribute`, which accepts:

1. Static `DocumentFragment` objects (`{ paths?, schemas?, tags?, securitySchemes? }`);
2. Sync or async functions `() => DocumentFragment | Promise<DocumentFragment>`;
3. `DocumentSource` subclasses implementing `contribute()`.

```ts
import { DocumentSource, type DocumentFragment } from "@sunx/openapi";

class BetterAuthDocs extends DocumentSource {
  async contribute(): Promise<DocumentFragment> {
    return {
      paths: {
        "/auth/sign-in": {
          post: {
            operationId: "auth_signIn",
            tags: ["Auth"],
            summary: "Sign in with credentials",
            responses: { "200": { description: "Signed in" } },
          },
        },
      },
      schemas: {
        AuthSession: {
          type: "object",
          properties: { token: { type: "string" } },
          required: ["token"],
        },
      },
      tags: [{ name: "Auth", description: "Authentication endpoints" }],
      securitySchemes: {
        cookieAuth: { type: "apiKey", name: "session", in: "cookie" },
      },
    };
  }
}
```

Declared routes, generated schemas, and configured `securitySchemes` always take precedence (conflicts record a warning rather than overwriting). Contributed component schemas and any generated components they reference are preserved during unreachable-schema pruning.

## Standalone Generation & CLI (`generateDocument` / `sunx-openapi`)

Generate OpenAPI JSON and YAML artifacts in CI/CD pipelines without booting a container or server.

### Programmatic Export: `generateDocument` / `generateDocumentAsync` + `toYaml`

```ts
import { generateDocument, generateDocumentAsync, toYaml } from "@sunx/openapi";

// Synchronous generation (when no async contributors are used)
const syncResult = generateDocument({
  title: "Payments API",
  version: "1.4.0",
  prefix: "/api/v1",
  modules: [usersModule, ordersModule], // Recursively scans nested imports by default
});

// Asynchronous generation (supports async DocumentSource / factory contributors)
const { document, warnings } = await generateDocumentAsync({
  title: "Payments API",
  version: "1.4.0",
  prefix: "/api/v1",
  modules: [usersModule, ordersModule],
  specVersion: "3.2.0",
  tagGroups: [{ name: "Core", description: "Core APIs", tags: ["Users", "Orders"] }],
  contribute: [new BetterAuthDocs()],
});

for (const w of warnings) console.warn(w);

await Bun.write("dist/openapi.json", JSON.stringify(document, null, 2));
await Bun.write("dist/openapi.yaml", toYaml(document)); // Zero-dep block YAML 1.2
```

### Standalone CLI: `sunx-openapi`

Export `openapi`, `default`, or a custom named config (plain object or sync/async factory function) from a TypeScript entry file:

```ts
// src/openapi.config.ts
import type { GenerateDocumentOptions } from "@sunx/openapi";
import { ordersModule, usersModule } from "./modules/index.ts";

export const openapi = {
  title: "Payments API",
  version: "1.4.0",
  prefix: "/api/v1",
  modules: [usersModule, ordersModule],
  securitySchemes: {
    bearer: { type: "http", scheme: "bearer", bearerFormat: "JWT" },
  },
  security: [{ bearer: [] }],
} satisfies GenerateDocumentOptions;
```

Run `bunx sunx-openapi`:

```sh
# Writes ./openapi.json by default
bunx sunx-openapi ./src/openapi.config.ts

# Infers YAML format from .yaml / .yml extension
bunx sunx-openapi ./src/openapi.config.ts --out docs/openapi.yaml

# Prints YAML directly to stdout (great for CI drift checks)
bunx sunx-openapi ./src/openapi.config.ts --stdout --yaml

# Selects a specific named export
bunx sunx-openapi ./src/openapi.config.ts --export=publicApi --format json --out public.json
```
