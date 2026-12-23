import { existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { dirname, isAbsolute, join, relative, resolve } from "node:path";
import { loadCliConfig } from "../../config.ts";
import { CliScaffoldError } from "../../errors.ts";
import { createColors, type CliIo } from "../../io.ts";
import { parseSchematicName, toSingularPascal } from "../../suggest.ts";
import type { GeneratedFile } from "../../templates/types.ts";
import {
  renderSchemas,
  renderRepository,
  renderService,
  renderController,
  renderModule,
  renderMiddleware,
  normalizeGlobalPrefix,
  renderResourceTest,
} from "./render.ts";
import { registerInAppModule } from "./registration.ts";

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
    : join(config.sourceRoot, "features");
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
          content: renderRepository(entity, `./${schemaName}`),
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
