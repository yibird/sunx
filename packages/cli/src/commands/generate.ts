import { existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { dirname, isAbsolute, join, relative, resolve } from "node:path";
import { loadCliConfig } from "../config.ts";
import { CliScaffoldError } from "../errors.ts";
import { createColors, type CliIo } from "../io.ts";
import { parseSchematicName, toSingularPascal } from "../suggest.ts";
import type { GeneratedFile } from "../templates/project.ts";

export type SchematicKind =
  "resource" | "module" | "controller" | "service" | "repository" | "middleware";

export interface GenerateSchematicOptions {
  readonly schematic: SchematicKind;
  readonly name: string;
  readonly path?: string;
  readonly flat?: boolean;
  readonly spec?: boolean;
  readonly transform?: boolean;
  readonly skipImport?: boolean;
  readonly dryRun?: boolean;
  readonly configPath?: string;
}

export interface GenerateSchematicResult {
  readonly schematic: SchematicKind;
  readonly files: readonly GeneratedFile[];
  readonly registeredIn: string | undefined;
  readonly manualImportHint: string | undefined;
  readonly dryRun: boolean;
}

function assertInsideRoot(root: string, target: string): void {
  const rel = relative(resolve(root), resolve(target));
  if (rel.startsWith("..") || isAbsolute(rel)) {
    throw new CliScaffoldError(`Refusing to write outside project root: "${target}".`);
  }
}

function normalizePosix(p: string): string {
  return p.replaceAll("\\", "/");
}

function renderSchemas(entity: string): string {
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
    "  body: z.object({",
    '    name: z.string().min(1, "name must not be empty"),',
    "  }),",
    "});",
    "",
    `export const find${entity}Schema = defineRouteSchemas({`,
    "  params: z.object({",
    "    id: z.string().min(1),",
    "  }),",
    "});",
    "",
  ].join("\n");
}

function renderRepository(entity: string, schemaImport: string, transform: boolean): string {
  return [
    ...(transform ? [] : ['import { Injectable } from "@sunxjs/core";', ""]),
    `import type { ${entity} } from "${schemaImport}";`,
    "",
    ...(transform ? [] : ["@Injectable()"]),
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

function renderService(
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

function renderController(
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
    'import { Controller, Delete, Get, noContent, Post, type Input } from "@sunxjs/http";',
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
    `  @Get("/:id", find${entity}Schema)`,
    `  getOne(input: Input<typeof find${entity}Schema, "/:id">) {`,
    "    return this.service.getById(input.params.id);",
    "  }",
    "",
    `  @Post("/", create${entity}Schema)`,
    `  create(input: Input<typeof create${entity}Schema>) {`,
    "    return this.service.create(input.body.name);",
    "  }",
    "",
    `  @Delete("/:id", find${entity}Schema)`,
    `  remove(input: Input<typeof find${entity}Schema, "/:id">) {`,
    "    this.service.remove(input.params.id);",
    "    return noContent();",
    "  }",
    "}",
    "",
  ].join("\n");
}

function renderModule(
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

function renderMiddleware(pascal: string): string {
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

function normalizeGlobalPrefix(raw: string | undefined): string {
  if (raw === undefined) return "/api/v1";
  const trimmed = raw.trim().replace(/\/+$/, "");
  if (trimmed.length === 0 || trimmed === "/") return "";
  return trimmed.startsWith("/") ? trimmed : `/${trimmed}`;
}

function renderResourceTest(slug: string, pascal: string, globalPrefix: string): string {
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

function isJsIdentStart(c: number): boolean {
  return (c >= 65 && c <= 90) || (c >= 97 && c <= 122) || c === 95 || c === 36;
}

function isJsIdentPart(c: number): boolean {
  return isJsIdentStart(c) || (c >= 48 && c <= 57);
}

function isHorizontalWs(c: number): boolean {
  return c === 32 || c === 9;
}

function isWs(c: number): boolean {
  return c === 32 || c === 9 || c === 10 || c === 13 || c === 11 || c === 12;
}

/** Skips a single/double-quoted string or template literal (including nested `${...}`). Returns end index or `-1`. */
function skipStringLiteral(source: string, start: number): number {
  const quote = source.charCodeAt(start);
  const len = source.length;
  let i = start + 1;
  while (i < len) {
    const c = source.charCodeAt(i);
    if (c === 92) {
      i += 2;
      continue;
    }
    if (quote === 96 && c === 36 && i + 1 < len && source.charCodeAt(i + 1) === 123) {
      i += 2;
      let depth = 1;
      while (i < len && depth > 0) {
        const next = skipTriviaOrString(source, i);
        if (next === -1) return -1;
        if (next > i) {
          i = next;
          continue;
        }
        const ic = source.charCodeAt(i);
        if (ic === 123) depth++;
        else if (ic === 125) depth--;
        i++;
      }
      if (depth !== 0) return -1;
      continue;
    }
    if (quote !== 96 && (c === 10 || c === 13)) return -1;
    i++;
    if (c === quote) return i;
  }
  return -1;
}

/** Skips whitespace, line/block comments, or string/template literals starting at `index`. Returns end index or `-1` on unterminated literal/comment. */
function skipTriviaOrString(source: string, index: number): number {
  const len = source.length;
  const c = source.charCodeAt(index);
  if (isWs(c)) {
    let i = index + 1;
    while (i < len && isWs(source.charCodeAt(i))) i++;
    return i;
  }
  if (c === 47 && index + 1 < len) {
    const n = source.charCodeAt(index + 1);
    if (n === 47) {
      let i = index + 2;
      while (i < len && source.charCodeAt(i) !== 10) i++;
      return i;
    }
    if (n === 42) {
      let i = index + 2;
      while (i + 1 < len) {
        if (source.charCodeAt(i) === 42 && source.charCodeAt(i + 1) === 47) return i + 2;
        i++;
      }
      return -1;
    }
  }
  if (c === 34 || c === 39 || c === 96) {
    return skipStringLiteral(source, index);
  }
  return index;
}

function skipWsAndComments(source: string, index: number): number {
  const len = source.length;
  let i = index;
  while (i < len) {
    const c = source.charCodeAt(i);
    if (isWs(c)) {
      i++;
      continue;
    }
    if (c === 47 && i + 1 < len) {
      const n = source.charCodeAt(i + 1);
      if (n === 47) {
        i += 2;
        while (i < len && source.charCodeAt(i) !== 10) i++;
        continue;
      }
      if (n === 42) {
        i += 2;
        let closed = false;
        while (i + 1 < len) {
          if (source.charCodeAt(i) === 42 && source.charCodeAt(i + 1) === 47) {
            i += 2;
            closed = true;
            break;
          }
          i++;
        }
        if (!closed) return -1;
        continue;
      }
    }
    break;
  }
  return i;
}

function skipLineTail(source: string, index: number): number {
  const len = source.length;
  let i = index;
  while (i < len && isHorizontalWs(source.charCodeAt(i))) i++;
  if (i < len && source.charCodeAt(i) === 59) {
    i++;
    while (i < len && isHorizontalWs(source.charCodeAt(i))) i++;
  }
  if (i + 1 < len && source.charCodeAt(i) === 47 && source.charCodeAt(i + 1) === 47) {
    i += 2;
    while (i < len && source.charCodeAt(i) !== 10 && source.charCodeAt(i) !== 13) i++;
  }
  return i;
}

function containsIdentifier(source: string, target: string): boolean {
  const len = source.length;
  let i = 0;
  while (i < len) {
    const next = skipTriviaOrString(source, i);
    if (next === -1) return false;
    if (next > i) {
      i = next;
      continue;
    }
    if (isJsIdentStart(source.charCodeAt(i))) {
      const start = i;
      i++;
      while (i < len && isJsIdentPart(source.charCodeAt(i))) i++;
      if (source.slice(start, i) === target) return true;
      continue;
    }
    i++;
  }
  return false;
}

function findLastImportEnd(source: string): number | undefined {
  const len = source.length;
  let i = 0;
  let brace = 0;
  let paren = 0;
  let bracket = 0;
  let prevChar = "";
  let lastImportEnd: number | undefined;

  while (i < len) {
    const next = skipTriviaOrString(source, i);
    if (next === -1) return undefined;
    if (next > i) {
      i = next;
      continue;
    }
    const c = source.charCodeAt(i);
    if (isJsIdentStart(c)) {
      const start = i;
      i++;
      while (i < len && isJsIdentPart(source.charCodeAt(i))) i++;
      const word = source.slice(start, i);
      if (word === "import" && brace === 0 && paren === 0 && bracket === 0 && prevChar !== ".") {
        const afterImport = skipWsAndComments(source, i);
        if (afterImport === -1) return undefined;
        const ahead = afterImport < len ? source[afterImport] : "";
        if (ahead !== "(" && ahead !== ".") {
          // Scan full import declaration (multiline named imports, side-effect imports, attributes).
          let j = afterImport;
          let impBrace = 0;
          let sawFrom = false;
          const isSideEffect = ahead === '"' || ahead === "'";
          let specifierEnd: number | undefined;
          let done = false;
          while (j < len) {
            const jc = source.charCodeAt(j);
            if (jc === 34 || jc === 39) {
              const strEnd = skipStringLiteral(source, j);
              if (strEnd === -1) return undefined;
              j = strEnd;
              if (impBrace === 0 && (sawFrom || isSideEffect)) {
                specifierEnd = j;
                const peek = skipWsAndComments(source, j);
                if (peek === -1) return undefined;
                if (peek < len && source.charCodeAt(peek) === 59) {
                  lastImportEnd = skipLineTail(source, peek);
                  i = lastImportEnd;
                  done = true;
                  break;
                }
                const maybeAttr =
                  peek < len && isJsIdentStart(source.charCodeAt(peek))
                    ? (() => {
                        let k = peek + 1;
                        while (k < len && isJsIdentPart(source.charCodeAt(k))) k++;
                        return source.slice(peek, k);
                      })()
                    : "";
                if (maybeAttr !== "with" && maybeAttr !== "assert") {
                  let tail = j;
                  while (tail < len && isHorizontalWs(source.charCodeAt(tail))) tail++;
                  if (
                    tail + 1 < len &&
                    source.charCodeAt(tail) === 47 &&
                    source.charCodeAt(tail + 1) === 47
                  ) {
                    tail = skipLineTail(source, tail);
                  }
                  lastImportEnd = tail;
                  i = tail;
                  done = true;
                  break;
                }
              }
              continue;
            }
            const trivia = skipTriviaOrString(source, j);
            if (trivia === -1) return undefined;
            if (trivia > j) {
              j = trivia;
              continue;
            }
            if (jc === 123) {
              impBrace++;
              j++;
              continue;
            }
            if (jc === 125) {
              if (impBrace > 0) impBrace--;
              j++;
              if (impBrace === 0 && specifierEnd !== undefined) {
                lastImportEnd = skipLineTail(source, j);
                i = lastImportEnd;
                done = true;
                break;
              }
              continue;
            }
            if (jc === 59 && impBrace === 0) {
              lastImportEnd = skipLineTail(source, j);
              i = lastImportEnd;
              done = true;
              break;
            }
            if (isJsIdentStart(jc)) {
              const ws = j;
              j++;
              while (j < len && isJsIdentPart(source.charCodeAt(j))) j++;
              if (impBrace === 0 && source.slice(ws, j) === "from") sawFrom = true;
              continue;
            }
            j++;
          }
          if (!done && specifierEnd !== undefined) {
            lastImportEnd = skipLineTail(source, specifierEnd);
            i = lastImportEnd;
          } else if (!done) {
            return undefined;
          }
          prevChar = ";";
          continue;
        }
      }
      prevChar = "w";
      continue;
    }
    if (c === 123) brace++;
    else if (c === 125) brace = Math.max(0, brace - 1);
    else if (c === 40) paren++;
    else if (c === 41) paren = Math.max(0, paren - 1);
    else if (c === 91) bracket++;
    else if (c === 93) bracket = Math.max(0, bracket - 1);
    prevChar = source[i]!;
    i++;
  }
  return lastImportEnd;
}

function findImportsArrayBounds(source: string): { open: number; close: number } | undefined {
  const len = source.length;
  let i = 0;
  let prevChar = "";

  while (i < len) {
    const next = skipTriviaOrString(source, i);
    if (next === -1) return undefined;
    if (next > i) {
      i = next;
      continue;
    }
    const c = source.charCodeAt(i);
    if (isJsIdentStart(c)) {
      const start = i;
      i++;
      while (i < len && isJsIdentPart(source.charCodeAt(i))) i++;
      const word = source.slice(start, i);
      const isModuleDecorator = word === "Module" && prevChar === "@";
      const isDefineModule = word === "defineModule" && prevChar !== ".";
      if (isModuleDecorator || isDefineModule) {
        let j = skipWsAndComments(source, i);
        if (j === -1) return undefined;
        // Skip optional generic type arguments on defineModule<...>(...)
        if (isDefineModule && j < len && source.charCodeAt(j) === 60) {
          let angle = 0;
          while (j < len) {
            const tr = skipTriviaOrString(source, j);
            if (tr === -1) return undefined;
            if (tr > j) {
              j = tr;
              continue;
            }
            const ch = source.charCodeAt(j);
            if (ch === 60) angle++;
            else if (ch === 62) {
              angle--;
              if (angle === 0) {
                j++;
                break;
              }
            }
            j++;
          }
          j = skipWsAndComments(source, j);
          if (j === -1) return undefined;
        }
        if (j >= len || source.charCodeAt(j) !== 40) {
          prevChar = "w";
          continue;
        }
        j = skipWsAndComments(source, j + 1);
        if (j === -1 || j >= len || source.charCodeAt(j) !== 123) {
          prevChar = "w";
          continue;
        }
        // Scan direct properties of the root module options object `{ ... }`.
        let braceDepth = 1;
        let parenDepth = 0;
        let bracketDepth = 0;
        let objPrev = "{";
        let k = j + 1;
        while (k < len && braceDepth > 0) {
          const tr = skipTriviaOrString(source, k);
          if (tr === -1) return undefined;
          if (tr > k) {
            k = tr;
            continue;
          }
          const kc = source.charCodeAt(k);
          if (
            braceDepth === 1 &&
            parenDepth === 0 &&
            bracketDepth === 0 &&
            (objPrev === "{" || objPrev === ",") &&
            isJsIdentStart(kc)
          ) {
            const ks = k;
            k++;
            while (k < len && isJsIdentPart(source.charCodeAt(k))) k++;
            const prop = source.slice(ks, k);
            if (prop === "imports") {
              const colonIdx = skipWsAndComments(source, k);
              if (colonIdx === -1) return undefined;
              if (colonIdx < len && source.charCodeAt(colonIdx) === 58) {
                const arrStart = skipWsAndComments(source, colonIdx + 1);
                if (arrStart === -1 || arrStart >= len || source.charCodeAt(arrStart) !== 91) {
                  return undefined;
                }
                let depth = 1;
                let m = arrStart + 1;
                while (m < len && depth > 0) {
                  const arrTrivia = skipTriviaOrString(source, m);
                  if (arrTrivia === -1) return undefined;
                  if (arrTrivia > m) {
                    m = arrTrivia;
                    continue;
                  }
                  const mc = source.charCodeAt(m);
                  if (mc === 91) depth++;
                  else if (mc === 93) {
                    depth--;
                    if (depth === 0) return { open: arrStart, close: m };
                  }
                  m++;
                }
                return undefined;
              }
            }
            objPrev = "w";
            continue;
          }
          if (kc === 123) braceDepth++;
          else if (kc === 125) braceDepth--;
          else if (kc === 40) parenDepth++;
          else if (kc === 41) parenDepth = Math.max(0, parenDepth - 1);
          else if (kc === 91) bracketDepth++;
          else if (kc === 93) bracketDepth = Math.max(0, bracketDepth - 1);
          objPrev = source[k]!;
          k++;
        }
      }
      prevChar = "w";
      continue;
    }
    prevChar = source[i]!;
    i++;
  }
  return undefined;
}

function hasTopLevelSpread(inner: string): boolean {
  const len = inner.length;
  let i = 0;
  let brace = 0;
  let paren = 0;
  let bracket = 0;
  while (i < len) {
    const next = skipTriviaOrString(inner, i);
    if (next === -1) return true;
    if (next > i) {
      i = next;
      continue;
    }
    const c = inner.charCodeAt(i);
    if (
      brace === 0 &&
      paren === 0 &&
      bracket === 0 &&
      c === 46 &&
      inner.charCodeAt(i + 1) === 46 &&
      inner.charCodeAt(i + 2) === 46
    ) {
      return true;
    }
    if (c === 123) brace++;
    else if (c === 125) brace = Math.max(0, brace - 1);
    else if (c === 40) paren++;
    else if (c === 41) paren = Math.max(0, paren - 1);
    else if (c === 91) bracket++;
    else if (c === 93) bracket = Math.max(0, bracket - 1);
    i++;
  }
  return false;
}

function findLastSignificantTokenEnd(inner: string): number {
  const len = inner.length;
  let i = 0;
  let lastEnd = 0;
  while (i < len) {
    const c = inner.charCodeAt(i);
    if (isWs(c)) {
      i++;
      continue;
    }
    if (c === 47 && i + 1 < len) {
      const n = inner.charCodeAt(i + 1);
      if (n === 47) {
        i += 2;
        while (i < len && inner.charCodeAt(i) !== 10) i++;
        continue;
      }
      if (n === 42) {
        i += 2;
        let closed = false;
        while (i + 1 < len) {
          if (inner.charCodeAt(i) === 42 && inner.charCodeAt(i + 1) === 47) {
            i += 2;
            closed = true;
            break;
          }
          i++;
        }
        if (!closed) return lastEnd;
        continue;
      }
    }
    if (c === 34 || c === 39 || c === 96) {
      const end = skipStringLiteral(inner, i);
      if (end === -1) return lastEnd;
      i = end;
      lastEnd = i;
      continue;
    }
    i++;
    lastEnd = i;
  }
  return lastEnd;
}

/**
 * Inserts an import and appends `moduleExportName` to `imports: [...]` inside `@Module({ ... })`
 * or `defineModule({ ... })` without reformatting unrelated lines. Returns `undefined` when ambiguous.
 */
export function registerInAppModule(
  sourceText: string,
  moduleExportName: string,
  importPath: string,
): string | undefined {
  if (containsIdentifier(sourceText, moduleExportName)) {
    return undefined;
  }

  const bounds = findImportsArrayBounds(sourceText);
  if (!bounds) return undefined;

  const inner = sourceText.slice(bounds.open + 1, bounds.close);
  if (hasTopLevelSpread(inner)) return undefined;

  const importLine = `import { ${moduleExportName} } from "${importPath}";`;
  const newline = sourceText.includes("\r\n") ? "\r\n" : "\n";
  const lastImportEnd = findLastImportEnd(sourceText);
  const lastTokenEnd = findLastSignificantTokenEnd(inner);

  let replacement: string;
  if (lastTokenEnd === 0 && inner.trim().length === 0) {
    replacement = moduleExportName;
  } else if (inner.includes("\n")) {
    const needsComma = lastTokenEnd > 0 && inner[lastTokenEnd - 1] !== ",";
    const indentMatch = /\n([ \t]+)(?!\/\/|\/\*)\S/.exec(inner) ?? /\n([ \t]+)\S/.exec(inner);
    const indent = indentMatch ? indentMatch[1]! : "    ";
    const closeIndentMatch = /\n([ \t]*)$/.exec(inner);
    const closeIndent = closeIndentMatch ? closeIndentMatch[1]! : "  ";
    const bodyWithoutCloseIndent = inner.replace(/[ \t]*$/, "");
    const commaAdjusted =
      needsComma && lastTokenEnd > 0
        ? `${bodyWithoutCloseIndent.slice(0, lastTokenEnd)},${bodyWithoutCloseIndent.slice(lastTokenEnd)}`
        : bodyWithoutCloseIndent;
    replacement = `${commaAdjusted.trimEnd()}${newline}${indent}${moduleExportName},${newline}${closeIndent}`;
  } else {
    const needsComma = lastTokenEnd > 0 && inner[lastTokenEnd - 1] !== ",";
    replacement =
      lastTokenEnd === 0
        ? `${moduleExportName} ${inner.trimStart()}`
        : `${inner.slice(0, lastTokenEnd)}${needsComma ? "," : ""} ${moduleExportName}${inner.slice(lastTokenEnd)}`;
  }

  // Apply the imports array edit first (later offset) so lastImportEnd stays valid.
  const withModule = `${sourceText.slice(0, bounds.open + 1)}${replacement}${sourceText.slice(bounds.close)}`;
  if (lastImportEnd !== undefined) {
    return `${withModule.slice(0, lastImportEnd)}${newline}${importLine}${withModule.slice(lastImportEnd)}`;
  }
  return `${importLine}${newline}${withModule}`;
}

/** Generates Feature-First Sunx files and optionally registers modules/resources in `app.module.ts`. */
export async function generateSchematic(
  options: GenerateSchematicOptions,
  io: CliIo,
): Promise<GenerateSchematicResult> {
  const { config, projectRoot } = await loadCliConfig(io.cwd, options.configPath);
  const parsed = parseSchematicName(options.name);
  const flat = options.flat ?? config.generate?.flat ?? false;
  const spec = options.spec ?? config.generate?.spec ?? true;
  const transform = options.transform ?? config.transform ?? false;
  const skipImport = options.skipImport ?? false;
  const dryRun = options.dryRun ?? false;
  const entity = toSingularPascal(parsed.slug);

  const baseSubdir = options.path
    ? normalizePosix(options.path).replace(/^\/+|\/+$/g, "")
    : join(config.sourceRoot, "modules");
  const targetBaseDir = resolve(
    projectRoot,
    baseSubdir,
    ...parsed.dirSegments,
    ...(flat ? [] : [parsed.slug]),
  );
  assertInsideRoot(projectRoot, targetBaseDir);

  const relDir = normalizePosix(relative(projectRoot, targetBaseDir));
  const files: GeneratedFile[] = [];
  let moduleExportName: string | undefined;
  let moduleFilePath: string | undefined;

  switch (options.schematic) {
    case "resource": {
      const schemaName = flat ? `${parsed.slug}.schemas.ts` : "schemas.ts";
      const repoName = flat ? `${parsed.slug}.repository.ts` : "repository.ts";
      const serviceName = flat ? `${parsed.slug}.service.ts` : "service.ts";
      const controllerName = flat ? `${parsed.slug}.controller.ts` : "controller.ts";
      const moduleName = flat ? `${parsed.slug}.module.ts` : "module.ts";
      files.push(
        { path: `${relDir}/${schemaName}`, content: renderSchemas(entity) },
        {
          path: `${relDir}/${repoName}`,
          content: renderRepository(entity, `./${schemaName}`, transform),
        },
        {
          path: `${relDir}/${serviceName}`,
          content: renderService(entity, `./${repoName}`, `./${schemaName}`, transform),
        },
        {
          path: `${relDir}/${controllerName}`,
          content: renderController(
            parsed.pascal,
            parsed.slug,
            entity,
            true,
            `./${serviceName}`,
            `./${schemaName}`,
            transform,
          ),
        },
        {
          path: `${relDir}/${moduleName}`,
          content: renderModule(
            parsed.pascal,
            entity,
            true,
            `./${repoName}`,
            `./${serviceName}`,
            `./${controllerName}`,
          ),
        },
      );
      if (spec) {
        files.push({
          path: `test/${parsed.slug}.e2e.test.ts`,
          content: renderResourceTest(
            parsed.slug,
            parsed.pascal,
            normalizeGlobalPrefix(config.globalPrefix),
          ),
        });
      }
      moduleExportName = `${parsed.pascal}Module`;
      moduleFilePath = resolve(projectRoot, `${relDir}/${moduleName}`);
      break;
    }
    case "module": {
      const moduleName = flat ? `${parsed.slug}.module.ts` : "module.ts";
      files.push({
        path: `${relDir}/${moduleName}`,
        content: renderModule(parsed.pascal, entity, false, "", "", ""),
      });
      moduleExportName = `${parsed.pascal}Module`;
      moduleFilePath = resolve(projectRoot, `${relDir}/${moduleName}`);
      break;
    }
    case "controller": {
      const controllerName = flat ? `${parsed.slug}.controller.ts` : "controller.ts";
      files.push({
        path: `${relDir}/${controllerName}`,
        content: renderController(parsed.pascal, parsed.slug, entity, false, "", "", transform),
      });
      break;
    }
    case "service": {
      const serviceName = flat ? `${parsed.slug}.service.ts` : "service.ts";
      files.push({
        path: `${relDir}/${serviceName}`,
        content: renderService(entity, undefined, undefined, transform),
      });
      break;
    }
    case "repository": {
      const repoName = flat ? `${parsed.slug}.repository.ts` : "repository.ts";
      const stub = [
        ...(transform ? [] : ['import { Injectable } from "@sunxjs/core";', ""]),
        ...(transform ? [] : ["@Injectable()"]),
        `export class ${entity}Repository {`,
        `  private readonly store = new Map<string, unknown>();`,
        "",
        "  get(id: string): unknown {",
        "    return this.store.get(id);",
        "  }",
        "",
        "  set(id: string, value: unknown): void {",
        "    this.store.set(id, value);",
        "  }",
        "}",
        "",
      ].join("\n");
      files.push({ path: `${relDir}/${repoName}`, content: stub });
      break;
    }
    case "middleware": {
      const mwName = flat ? `${parsed.slug}.middleware.ts` : "middleware.ts";
      files.push({
        path: `${relDir}/${mwName}`,
        content: renderMiddleware(parsed.pascal),
      });
      break;
    }
  }

  // All-or-nothing collision check before writing anything.
  for (const file of files) {
    const abs = resolve(projectRoot, file.path);
    assertInsideRoot(projectRoot, abs);
    if (existsSync(abs)) {
      throw new CliScaffoldError(`Refusing to overwrite existing file: "${file.path}".`);
    }
  }

  let registeredIn: string | undefined;
  let manualImportHint: string | undefined;
  let nextAppModuleContent: string | undefined;
  const appModulePath = join(projectRoot, config.sourceRoot, "app.module.ts");

  if (!skipImport && moduleExportName && moduleFilePath) {
    let importPath = normalizePosix(relative(dirname(appModulePath), moduleFilePath));
    if (!importPath.startsWith(".")) importPath = `./${importPath}`;

    if (existsSync(appModulePath)) {
      const original = readFileSync(appModulePath, "utf8");
      const updated = registerInAppModule(original, moduleExportName, importPath);
      if (updated !== undefined) {
        nextAppModuleContent = updated;
        registeredIn = normalizePosix(relative(projectRoot, appModulePath));
      } else {
        manualImportHint = `import { ${moduleExportName} } from "${importPath}"; // add ${moduleExportName} to imports in app.module.ts`;
      }
    } else {
      manualImportHint = `import { ${moduleExportName} } from "${importPath}"; // register in your root module imports`;
    }
  }

  const colors = createColors(io.env, "stdout");
  if (dryRun) {
    io.stdout(colors.cyan(`[dry-run] Would generate ${files.length} file(s):`));
    for (const file of files) {
      io.stdout(`  ${colors.dim("+")} ${file.path}`);
    }
    if (registeredIn) {
      io.stdout(`  ${colors.dim("~")} ${registeredIn} (register ${moduleExportName})`);
    } else if (manualImportHint) {
      io.stdout(colors.yellow(`Manual registration needed: ${manualImportHint}`));
    }
    return {
      schematic: options.schematic,
      files,
      registeredIn,
      manualImportHint,
      dryRun: true,
    };
  }

  for (const file of files) {
    const abs = resolve(projectRoot, file.path);
    mkdirSync(dirname(abs), { recursive: true });
    writeFileSync(abs, file.content, "utf8");
    io.stdout(`  ${colors.green("+")} ${file.path}`);
  }
  if (nextAppModuleContent !== undefined && registeredIn !== undefined) {
    writeFileSync(appModulePath, nextAppModuleContent, "utf8");
    io.stdout(`  ${colors.cyan("~")} ${registeredIn} (registered ${moduleExportName})`);
  } else if (manualImportHint) {
    io.stdout(colors.yellow(`Add manually: ${manualImportHint}`));
  }

  return {
    schematic: options.schematic,
    files,
    registeredIn,
    manualImportHint,
    dryRun: false,
  };
}
