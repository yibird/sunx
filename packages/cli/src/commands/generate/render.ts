export function renderSchemas(entity: string): string {
  return [
    'import { defineRouteSchemas } from "@sunxjs/http";',
    'import { z } from "zod";',
    "",
    `export interface ${entity} {`,
    "  readonly id: string;",
    "  readonly name: string;",
    "  readonly createdAt: string;",
    "}",
    "",
    `export const create${entity}Schema = defineRouteSchemas({`,
    '  path: "/",',
    "  body: z.object({",
    '    name: z.string().min(1, "name must not be empty"),',
    "  }),",
    "});",
    "",
    `export const find${entity}Schema = defineRouteSchemas({`,
    '  path: "/:id",',
    "  params: z.object({",
    "    id: z.string().min(1),",
    "  }),",
    "});",
    "",
  ].join("\n");
}

export function renderRepository(entity: string, schemaImport: string): string {
  return [
    `import type { ${entity} } from "${schemaImport}";`,
    "",
    `export class ${entity}Repository {`,
    `  private readonly store = new Map<string, ${entity}>();`,
    "",
    `  save(item: ${entity}): ${entity} {`,
    "    this.store.set(item.id, item);",
    "    return item;",
    "  }",
    "",
    `  findAll(): ${entity}[] {`,
    "    return [...this.store.values()];",
    "  }",
    "",
    `  findById(id: string): ${entity} | undefined {`,
    "    return this.store.get(id);",
    "  }",
    "",
    "  delete(id: string): boolean {",
    "    return this.store.delete(id);",
    "  }",
    "}",
    "",
  ].join("\n");
}

export function renderService(
  entity: string,
  repoImport: string | undefined,
  schemaImport: string | undefined,
  transform: boolean,
): string {
  if (!repoImport || !schemaImport) {
    return [
      ...(transform ? [] : ['import { Injectable } from "@sunxjs/core";', ""]),
      ...(transform ? [] : ["@Injectable()"]),
      `export class ${entity}Service {`,
      "  ping(): string {",
      `    return "${entity}Service ok";`,
      "  }",
      "}",
      "",
    ].join("\n");
  }
  return [
    ...(transform ? [] : ['import { Injectable } from "@sunxjs/core";']),
    'import { NotFoundError } from "@sunxjs/http";',
    `import { ${entity}Repository } from "${repoImport}";`,
    `import type { ${entity} } from "${schemaImport}";`,
    "",
    ...(transform ? [] : [`@Injectable(${entity}Repository)`]),
    `export class ${entity}Service {`,
    `  constructor(private readonly repo: ${entity}Repository) {}`,
    "",
    `  list(): ${entity}[] {`,
    "    return this.repo.findAll();",
    "  }",
    "",
    `  getById(id: string): ${entity} {`,
    "    const item = this.repo.findById(id);",
    "    if (!item) {",
    `      throw new NotFoundError(\`${entity} "\${id}" not found.\`);`,
    "    }",
    "    return item;",
    "  }",
    "",
    `  create(name: string): ${entity} {`,
    `    const item: ${entity} = {`,
    "      id: Bun.randomUUIDv7(),",
    "      name,",
    "      createdAt: new Date().toISOString(),",
    "    };",
    "    return this.repo.save(item);",
    "  }",
    "",
    "  remove(id: string): void {",
    "    if (!this.repo.delete(id)) {",
    `      throw new NotFoundError(\`${entity} "\${id}" not found.\`);`,
    "    }",
    "  }",
    "}",
    "",
  ].join("\n");
}

export function renderController(
  pascal: string,
  slug: string,
  entity: string,
  resourceMode: boolean,
  serviceImport: string,
  schemaImport: string,
  transform: boolean,
): string {
  if (!resourceMode) {
    return [
      ...(transform ? [] : ['import { Injectable } from "@sunxjs/core";']),
      'import { Controller, Get } from "@sunxjs/http";',
      "",
      ...(transform ? [] : ["@Injectable()"]),
      `@Controller("/${slug}")`,
      `export class ${pascal}Controller {`,
      '  @Get("/")',
      "  list() {",
      `    return { resource: "${slug}", items: [] };`,
      "  }",
      "}",
      "",
    ].join("\n");
  }
  return [
    ...(transform ? [] : ['import { Injectable } from "@sunxjs/core";']),
    'import { Controller, Delete, Get, noContent, Post, type RouteContext } from "@sunxjs/http";',
    `import { create${entity}Schema, find${entity}Schema } from "${schemaImport}";`,
    `import { ${entity}Service } from "${serviceImport}";`,
    "",
    ...(transform ? [] : [`@Injectable(${entity}Service)`]),
    `@Controller("/${slug}")`,
    `export class ${pascal}Controller {`,
    `  constructor(private readonly service: ${entity}Service) {}`,
    "",
    '  @Get("/")',
    "  list() {",
    "    return { items: this.service.list() };",
    "  }",
    "",
    `  @Get(find${entity}Schema)`,
    `  getOne(ctx: RouteContext<typeof find${entity}Schema>) {`,
    "    return this.service.getById(ctx.params.id);",
    "  }",
    "",
    `  @Post(create${entity}Schema)`,
    `  create(ctx: RouteContext<typeof create${entity}Schema>) {`,
    "    return this.service.create(ctx.body.name);",
    "  }",
    "",
    `  @Delete(find${entity}Schema)`,
    `  remove(ctx: RouteContext<typeof find${entity}Schema>) {`,
    "    this.service.remove(ctx.params.id);",
    "    return noContent();",
    "  }",
    "}",
    "",
  ].join("\n");
}

export function renderModule(
  pascal: string,
  entity: string,
  resourceMode: boolean,
  repoImport: string,
  serviceImport: string,
  controllerImport: string,
): string {
  if (!resourceMode) {
    return [
      'import { defineModule } from "@sunxjs/core";',
      "",
      `export const ${pascal}Module = defineModule({`,
      `  name: "${pascal}Module",`,
      "  providers: [],",
      "  exports: [],",
      "});",
      "",
    ].join("\n");
  }
  return [
    'import { defineModule } from "@sunxjs/core";',
    `import { ${pascal}Controller } from "${controllerImport}";`,
    `import { ${entity}Repository } from "${repoImport}";`,
    `import { ${entity}Service } from "${serviceImport}";`,
    "",
    `export const ${pascal}Module = defineModule({`,
    `  name: "${pascal}Module",`,
    `  providers: [${entity}Repository, ${entity}Service, ${pascal}Controller],`,
    `  exports: [${entity}Service],`,
    "});",
    "",
  ].join("\n");
}

export function renderMiddleware(pascal: string): string {
  return [
    'import type { HttpMiddleware } from "@sunxjs/http";',
    "",
    `export function ${pascal[0]!.toLowerCase()}${pascal.slice(1)}Middleware(): HttpMiddleware {`,
    "  return {",
    `    name: "${pascal}Middleware",`,
    "    async handle(_ctx, next) {",
    "      return next();",
    "    },",
    "  };",
    "}",
    "",
  ].join("\n");
}

export function normalizeGlobalPrefix(raw: string | undefined): string {
  if (raw === undefined) return "/api/v1";
  const trimmed = raw.trim().replace(/\/+$/, "");
  if (trimmed.length === 0 || trimmed === "/") return "";
  return trimmed.startsWith("/") ? trimmed : `/${trimmed}`;
}

export function renderResourceTest(slug: string, pascal: string, globalPrefix: string): string {
  const baseUrl = `${globalPrefix}/${slug}`;
  return [
    'import { afterAll, beforeAll, describe, expect, test } from "bun:test";',
    'import { createLogger } from "@sunxjs/core";',
    'import type { HttpApp } from "@sunxjs/http";',
    'import { buildApp } from "../src/app.ts";',
    "",
    `describe("${pascal} resource e2e", () => {`,
    "  let app: HttpApp;",
    "",
    "  beforeAll(async () => {",
    '    app = await buildApp(createLogger({ level: "silent" }));',
    "  });",
    "",
    "  afterAll(async () => {",
    "    await app.close();",
    "  });",
    "",
    `  test("POST, GET, and DELETE ${baseUrl}", async () => {`,
    "    const createRes = await app.inject({",
    '      method: "POST",',
    `      url: "${baseUrl}",`,
    `      json: { name: "Sample ${pascal}" },`,
    "    });",
    "    expect(createRes.status).toBe(201);",
    "    const created = (await createRes.json()) as { id: string; name: string };",
    "",
    `    const getRes = await app.inject(\`${baseUrl}/\${created.id}\`);`,
    "    expect(getRes.status).toBe(200);",
    "    expect(await getRes.json()).toEqual(created);",
    "",
    "    const delRes = await app.inject({",
    '      method: "DELETE",',
    `      url: \`${baseUrl}/\${created.id}\`,`,
    "    });",
    "    expect(delRes.status).toBe(204);",
    "  });",
    "});",
    "",
  ].join("\n");
}
