# Interactive UI Renderers

`@sunxjs/openapi` ships two optional UI renderers isolated in dedicated subpaths (`@sunxjs/openapi/scalar` and `@sunxjs/openapi/swagger`), defaulting to **`assets: "package"` self-hosted same-origin mode** (no third-party CDN calls, Scalar online fonts off, Swagger `validatorUrl: null`).

## 1. Scalar (`@sunxjs/openapi/scalar`) & Swagger UI (`@sunxjs/openapi/swagger`)

```ts
import { ScalarRenderer } from "@sunxjs/openapi/scalar";
import { SwaggerRenderer } from "@sunxjs/openapi/swagger";

// Self-hosted Scalar (requires: bun add @scalar/api-reference)
const scalar = new ScalarRenderer({
  theme: "deepSpace",
  layout: "modern",
  darkMode: true,
  persistAuth: true,
  documentDownloadType: "both",
});

// Zero-install CDN mode
const cdnScalar = new ScalarRenderer({ assets: "cdn" });

// Self-hosted Swagger UI (requires: bun add swagger-ui-dist)
const swagger = new SwaggerRenderer({
  docExpansion: "list",
  deepLinking: true,
  displayRequestDuration: true,
  filter: true,
  persistAuthorization: true,
});
```

## 2. `ETag` / `304` Caching & Graceful Fallback

`OpenApiExplorer` pre-computes SHA-256 `ETag` headers for both `/openapi.json` and `/docs` HTML, returning `304 Not Modified` on matching `If-None-Match`. If a renderer throws (for example, a missing optional peer package), `/docs` serves a redacted `500` fallback page while `/openapi.json` stays available.

## 3. Custom `DocsRenderer` & Contract Testing (`@sunxjs/openapi/testing`)

```ts
import { test } from "bun:test";
import { renderShell, type DocsRenderer, type OpenApiDocument, type PageOptions } from "@sunxjs/openapi";
import { verifyDocsRendererContract } from "@sunxjs/openapi/testing";

export class CustomRenderer implements DocsRenderer {
  async page(document: OpenApiDocument, options: PageOptions): Promise<string> {
    return renderShell({
      title: document.info.title,
      document,
      mountId: "custom-docs",
      scripts: [`${options.mountedAt}/app.js`],
    });
  }
  async asset(name: string): Promise<Response> {
    return name === "app.js"
      ? new Response("console.log('ready');", { headers: { "content-type": "text/javascript" } })
      : new Response("Not Found", { status: 404 });
  }
}

test("renderer contract", async () => {
  await verifyDocsRendererContract(new CustomRenderer(), { assets: ["app.js"] });
});
```
