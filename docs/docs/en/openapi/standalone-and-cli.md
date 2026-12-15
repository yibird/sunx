# Standalone Export, YAML & CLI

Generate static OpenAPI JSON or YAML files in CI without starting an HTTP server, DI container, or `@sunxjs/transform` preload.

## 1. Programmatic Generation (`generateDocument` / `generateDocumentAsync` / `toYaml`)

```ts
import { generateDocumentAsync, toYaml } from "@sunxjs/openapi";
import { OrdersModule, UsersModule } from "./modules/index.ts";

const { document, warnings } = await generateDocumentAsync({
  title: "Commerce API",
  version: "1.4.0",
  prefix: "/api/v1",
  modules: [UsersModule, OrdersModule],
  specVersion: "3.2.0",
});

for (const w of warnings) console.warn(w);
await Bun.write("dist/openapi.json", JSON.stringify(document, null, 2));
await Bun.write("dist/openapi.yaml", toYaml(document)); // Zero-dep block YAML 1.2
```

## 2. Standalone CLI (`sunx-openapi`)

Export `openapi` or `default` (object or sync/async factory) from a config module:

```bash
bunx sunx-openapi ./src/openapi.config.ts
bunx sunx-openapi ./src/openapi.config.ts --out docs/openapi.yaml
bunx sunx-openapi ./src/openapi.config.ts --stdout --yaml
bunx sunx-openapi ./src/openapi.config.ts --export=publicApi --format json --out dist/public.json
```

## 3. Error Classes (`OpenApiError`)

| Error Class | Meaning |
|---|---|
| `OpenApiError` | Base OpenAPI runtime error |
| `OpenApiDefinitionError` | Invalid title/version/prefix/mount, route collision, undeclared `@ApiSecurity` scheme, 3.2 tag group cycle, or `schema` on `204` |
