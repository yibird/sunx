# Security, Tag Groups & Contributors

## 1. Security Schemes & `@ApiSecurity`

```ts
import { Controller, Get } from "@sunxjs/http";
import { ApiSecurity, OpenApiModule } from "@sunxjs/openapi";

export const openApi = OpenApiModule.forRoot({
  title: "Payments API",
  version: "1.4.0",
  securitySchemes: {
    bearer: { type: "http", scheme: "bearer", bearerFormat: "JWT" },
    apiKey: { type: "apiKey", name: "x-api-key", in: "header" },
  },
  security: [{ bearer: [] }], // Document-wide default
});

@ApiSecurity({ bearer: [] })
@Controller("/admin")
export class AdminController {
  @ApiSecurity() // Explicit public endpoint (emits security: [])
  @Get("/health")
  health() {
    return { status: "up" };
  }

  @ApiSecurity({ bearer: ["admin"] }, { apiKey: [] }) // OR across arguments; AND within one object
  @Get("/metrics")
  metrics() {
    return { ok: true };
  }
}
```

## 2. Tag Groups & OpenAPI 3.2

- Under `specVersion: "3.1.0"` (default), `tagGroups` emits `x-tagGroups` (and warns on ungrouped tags).
- Under `specVersion: "3.2.0"`, `tagGroups` emits standard `TagObject.parent` hierarchy and omits `x-tagGroups`.

## 3. Access Control (`authorize`) & Middleware Bypass (`isOpenApiDocsRoute`)

`authorize` gates `/openapi.json`, `/docs`, and all static assets uniformly (`true` allows, `Response` is returned verbatim, any other value returns `404`):

```ts
import { isOpenApiDocsRoute, OpenApiModule } from "@sunxjs/openapi";
import type { HttpContext, HttpNext } from "@sunxjs/http";

export const openApi = OpenApiModule.forRoot({
  title: "Internal API",
  version: "2.0.0",
  authorize: async (request) => {
    const cookie = request.headers.get("cookie") ?? "";
    return cookie.includes("docs_session=")
      ? verifyDocsSession(cookie)
      : new Response("Unauthorized", { status: 401 });
  },
});

export const businessAuthMiddleware = async (ctx: HttpContext, next: HttpNext) => {
  if (isOpenApiDocsRoute(ctx.route)) return next();
  return verifyApiAuth(ctx, next);
};
```

## 4. External Contributors (`contribute` / `DocumentSource`)

Merge non-controller endpoints via static `DocumentFragment` objects, sync/async functions, or `DocumentSource` subclasses. Declared controller routes, generated schemas, and configured `securitySchemes` always take precedence (collisions emit warnings).
