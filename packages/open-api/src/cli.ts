#!/usr/bin/env bun
import { errorMessage, isFunc } from "@sunxjs/core/internal";
import { isAbsolute } from "node:path";
import { pathToFileURL } from "node:url";
import { generateDocumentAsync } from "./generate/document.ts";
import { type GenerateDocumentOptions } from "./generate/contracts.ts";
import { generateTypeScriptClient } from "./codegen/client.ts";
import { toYaml } from "./yaml.ts";

type OutputFormat = "json" | "yaml";

interface CliConfig extends GenerateDocumentOptions {}

interface ParsedArgs {
  readonly entry: string | undefined;
  readonly out: string | undefined;
  readonly format: OutputFormat | undefined;
  readonly stdout: boolean;
  readonly exportName: string | undefined;
  readonly client: string | undefined;
  readonly tanstack: boolean;
  readonly help: boolean;
}

interface ExportedModule extends Record<string, unknown> {
  readonly openapi?: CliConfig | (() => CliConfig | Promise<CliConfig>);
  readonly default?: CliConfig | (() => CliConfig | Promise<CliConfig>);
}

const usage = `Usage: sunx-openapi <entry> [options]

  <entry>             A TypeScript file exporting \`openapi\`, \`default\`, or a
                      config under --export. The config contains controllers or
                      modules and document info; no container or server is created.
  --export=<name>     Use a specific named export.
  --out=<file>        Output path. Default openapi.json / openapi.yaml.
  --client=<file>     Also generate a zero-dependency TypeScript Fetch SDK.
  --tanstack          Include TanStack Query helper factories in --client output.
  --format=<fmt>      json or yaml. Inferred from --out extension otherwise.
  --yaml / --json     Shorthand for --format.
  --stdout            Write the document to stdout.
  --help, -h          Show this message.`;

/** 读取 `--name=value` 或 `--name value` 形式的选项值，并防止把下一个标志误当成参数值。 */
const flagValue = (
  argv: readonly string[],
  index: number,
  name: string,
): { readonly value: string; readonly next: number } => {
  const arg = argv[index] as string;
  if (arg.startsWith(`--${name}=`)) {
    return { value: arg.slice(name.length + 3), next: index };
  }
  const value = argv[index + 1];
  if (value === undefined || value.startsWith("-")) {
    throw new Error(`--${name} requires a value.`);
  }
  return { value, next: index + 1 };
};

/** 解析命令行参数；严格拒绝未知的单短横/双短横选项与空的 `--out=` / `--export=`。 */
const parseArgs = (argv: readonly string[]): ParsedArgs => {
  let entry: string | undefined;
  let out: string | undefined;
  let format: OutputFormat | undefined;
  let stdout = false;
  let exportName: string | undefined;
  let client: string | undefined;
  let tanstack = false;
  let help = false;
  let positionalOnly = false;

  for (let index = 0; index < argv.length; index += 1) {
    const arg = argv[index] as string;
    if (!positionalOnly) {
      if (arg === "--") {
        positionalOnly = true;
        continue;
      }
      if (arg === "--help" || arg === "-h") {
        help = true;
        continue;
      }
      if (arg === "--stdout") {
        stdout = true;
        continue;
      }
      if (arg === "--yaml") {
        format = "yaml";
        continue;
      }
      if (arg === "--json") {
        format = "json";
        continue;
      }
      if (arg === "--tanstack") {
        tanstack = true;
        continue;
      }
      if (arg === "--client" || arg.startsWith("--client=")) {
        const parsed = flagValue(argv, index, "client");
        if (parsed.value === undefined || parsed.value.trim() === "") {
          throw new Error("--client requires a file path.");
        }
        client = parsed.value;
        index = parsed.next;
        continue;
      }
      if (arg === "--out" || arg.startsWith("--out=")) {
        const parsed = flagValue(argv, index, "out");
        if (parsed.value === undefined || parsed.value.trim() === "") {
          throw new Error("--out requires a value.");
        }
        out = parsed.value;
        index = parsed.next;
        continue;
      }
      if (arg === "--format" || arg.startsWith("--format=")) {
        const parsed = flagValue(argv, index, "format");
        if (parsed.value !== "json" && parsed.value !== "yaml") {
          throw new Error("--format must be json or yaml.");
        }
        format = parsed.value;
        index = parsed.next;
        continue;
      }
      if (arg === "--export" || arg.startsWith("--export=")) {
        const parsed = flagValue(argv, index, "export");
        if (parsed.value === undefined || parsed.value.trim() === "") {
          throw new Error("--export requires a name.");
        }
        exportName = parsed.value;
        index = parsed.next;
        continue;
      }
      if (arg.startsWith("-")) throw new Error(`Unknown option: ${arg}`);
    }
    if (entry !== undefined) throw new Error(`Unexpected argument: ${arg}`);
    entry = arg;
  }

  if (format === undefined && out !== undefined && /\.ya?ml$/i.test(out)) {
    format = "yaml";
  }
  return { entry, out, format, stdout, exportName, client, tanstack, help };
};

const isExplicitPath = (entry: string): boolean =>
  isAbsolute(entry) ||
  entry.startsWith("./") ||
  entry.startsWith("../") ||
  entry.startsWith(".\\") ||
  entry.startsWith("..\\");

/**
 * 解析入口模块路径：
 * 非显式相对/绝对路径时优先查找当前工作目录下的 `./${entry}`，
 * 找不到时再回退为裸包名解析，避免同名依赖包意外遮蔽本地配置文件。
 */
const locate = (entry: string): string | undefined => {
  const candidates = isExplicitPath(entry) ? [entry] : [`./${entry}`, entry];
  for (const specifier of candidates) {
    try {
      return Bun.resolveSync(specifier, process.cwd());
    } catch {
      continue;
    }
  }
  return undefined;
};

/** 从入口模块提取配置对象（支持同步/异步工厂函数导出）。 */
const loadConfig = async (
  exported: ExportedModule,
  exportName: string | undefined,
): Promise<CliConfig> => {
  const candidate =
    exportName !== undefined ? exported[exportName] : (exported.openapi ?? exported.default);

  if (candidate === undefined) {
    throw new Error(
      exportName !== undefined
        ? `Entry has no export "${exportName}".`
        : "Entry must export `openapi` or `default`.",
    );
  }
  const value = isFunc(candidate) ? await candidate() : await candidate;
  if (typeof value !== "object" || value === null) {
    throw new Error("OpenAPI config must be an object.");
  }
  return value as CliConfig;
};

/** CLI 的可测试入口；执行文档生成并输出到文件或 stdout，返回进程退出码。 */
export async function run(argv: readonly string[]): Promise<number> {
  try {
    const parsed = parseArgs(argv);
    if (parsed.help) {
      console.log(usage);
      return 0;
    }
    if (parsed.entry === undefined) {
      console.error(usage);
      return 1;
    }

    const path = locate(parsed.entry);
    if (path === undefined) {
      throw new Error(`Cannot resolve ${parsed.entry} from ${process.cwd()}.`);
    }

    const exported = (await import(pathToFileURL(path).href)) as ExportedModule;
    const config = await loadConfig(exported, parsed.exportName);
    const { document, warnings } = await generateDocumentAsync(config);
    for (const warning of warnings) console.error(`warning: ${warning}`);

    const format: OutputFormat = parsed.format ?? "json";
    const text = format === "yaml" ? toYaml(document) : `${JSON.stringify(document, null, 2)}\n`;

    if (parsed.stdout) {
      console.log(text.trimEnd());
      return 0;
    }

    const out = parsed.out ?? (format === "yaml" ? "openapi.yaml" : "openapi.json");
    const bytes = await Bun.write(out, text);
    console.log(
      `wrote ${out} (${(bytes / 1024).toFixed(1)} KiB, ${Object.keys(document.paths).length} paths)`,
    );
    if (parsed.client !== undefined) {
      const sdk = generateTypeScriptClient(document, { tanstackQuery: parsed.tanstack });
      const sdkBytes = await Bun.write(parsed.client, sdk);
      console.log(`wrote ${parsed.client} (${(sdkBytes / 1024).toFixed(1)} KiB TypeScript SDK)`);
    }
    return 0;
  } catch (error) {
    console.error(errorMessage(error));
    return 1;
  }
}

// 通过 process.exitCode 而非 process.exit() 退出，避免截断尚未刷新完的管道 stdout
if (import.meta.main) process.exitCode = await run(Bun.argv.slice(2));
