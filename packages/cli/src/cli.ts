#!/usr/bin/env bun
import { assertEnumChoice, expandShortFlags, readFlagValue, unknownFlagError } from "./args.ts";
import { buildProject } from "./commands/build.ts";
import { generateSchematic, type SchematicKind } from "./commands/generate.ts";
import { printEnvironmentInfo } from "./commands/info.ts";
import { scaffoldProject, type PackageManager } from "./commands/new.ts";
import { startProject } from "./commands/start.ts";
import type { SourcemapMode } from "./config.ts";
import { CliError, CliUsageError } from "./errors.ts";
import { createColors, createProcessIo, type CliIo } from "./io.ts";
import { suggestClosest } from "./suggest.ts";
import type { ProjectTemplate } from "./templates/project.ts";
import { CLI_VERSION } from "./version.ts";

const PACKAGE_MANAGERS: readonly PackageManager[] = ["bun", "pnpm", "npm", "yarn"];
const TEMPLATES: readonly ProjectTemplate[] = ["standard", "minimal"];
const SOURCEMAPS: readonly SourcemapMode[] = ["none", "linked", "external", "inline"];

const SCHEMATIC_ALIASES: Readonly<Record<string, SchematicKind>> = {
  resource: "resource",
  res: "resource",
  module: "module",
  mo: "module",
  controller: "controller",
  co: "controller",
  service: "service",
  s: "service",
  provider: "service",
  repository: "repository",
  repo: "repository",
  r: "repository",
  middleware: "middleware",
  mi: "middleware",
};

type CommandName = "new" | "generate" | "start" | "dev" | "build" | "info" | "help";

const COMMAND_ALIASES: Readonly<Record<string, CommandName>> = {
  new: "new",
  n: "new",
  generate: "generate",
  g: "generate",
  start: "start",
  dev: "dev",
  build: "build",
  info: "info",
  i: "info",
  help: "help",
};

const ROOT_HELP = `Usage: sunx <command> [options]

Create:
  new, n <name>              Create a new Sunx project (e.g. bunx @sunxjs/cli new my-app)
  generate, g <type> <name>  Generate Feature-First files and register modules

Run:
  start                      Run the app directly with Bun (no compile step)
  dev                        Alias for "sunx start --watch"
  build                      Bundle with Bun.build or compile a single executable

Other:
  info, i                    Show OS, Bun, CLI, and @sunxjs/* package versions
  help [command]             Show help for a command

Global flags:
  -h, --help                 Show help
  -v, --version              Show CLI version`;

const COMMAND_HELP: Readonly<Record<string, string>> = {
  new: `Usage: sunx new <name> [options]

Options:
  --directory <dir>          Target directory (default: ./<folder-name>)
  --template <name>          standard (default) or minimal
  --transform                Enable @sunxjs/transform/preload (omit @Injectable)
  -p, --package-manager <pm> bun (default), pnpm, npm, or yarn
  -s, --skip-install         Skip installing dependencies
  -g, --skip-git             Skip running git init
  -t, --skip-tests           Do not generate test files
  -d, --dry-run              Preview planned files without writing
  -h, --help                 Show help`,

  generate: `Usage: sunx generate <schematic> <name> [options]

Schematics:
  resource, res              Full Feature-First CRUD module + e2e test
  module, mo                 Module registered in app.module.ts
  controller, co             HTTP controller
  service, s, provider       Injectable service
  repository, repo, r        Injectable repository
  middleware, mi             HTTP middleware factory

Options:
  --path <dir>               Custom directory under the project root
  --[no-]flat                Write flat files instead of a subdirectory
  --[no-]spec                Generate e2e test file (resource only)
  --[no-]transform           Omit @Injectable annotations
  --skip-import              Do not edit src/app.module.ts
  -d, --dry-run              Preview files without writing
  -c, --config <file>        Path to sunx.config.ts / sunx.json
  -h, --help                 Show help`,

  start: `Usage: sunx start [options] [-- <app-args>]

Options:
  -w, --watch                Restart on file changes (bun --watch)
  --hot                      Reload modules in place (bun --hot)
  -d, --debug[=host:port]    Start Bun inspector
  --port <n>                 Set PORT environment variable
  --env-file <file>          Load an env file (repeatable)
  -c, --config <file>        Path to sunx.config.ts / sunx.json
  -h, --help                 Show help`,

  dev: `Usage: sunx dev [options] [-- <app-args>]

Alias for "sunx start --watch".`,

  build: `Usage: sunx build [options]

Options:
  --[no-]compile             Compile a standalone executable
  --[no-]aot                 Compile to native machine code via Bun 1.5 AOT (implies --compile)
  --[no-]trim                Strip unused exports before compiling (with --compile / --aot)
  --[no-]bytecode            Precompile bytecode (with --compile)
  --[no-]minify              Minify whitespace/syntax (keeps class names)
  --sourcemap[=mode]         none (default), linked, external, or inline
  --target <target>          bun (default) or bun-<os>-<arch> (with --compile)
  --outdir <dir>             Output directory (default: dist)
  --external <pkg>           Keep package external (repeatable)
  --[no-]transform           Enable/disable @sunxjs/transform plugin
  -c, --config <file>        Path to sunx.config.ts / sunx.json
  -h, --help                 Show help`,

  info: `Usage: sunx info

Prints OS, CPU architecture, Bun version, @sunxjs/cli version, active config path,
and resolved @sunxjs/* versions in the current project.`,
};

function parsePositiveInt(optionName: string, raw: string): number {
  const num = Number(raw);
  if (!Number.isInteger(num) || num <= 0 || num > 65535) {
    throw new CliUsageError(`${optionName} must be an integer between 1 and 65535 (got "${raw}").`);
  }
  return num;
}

function flagName(arg: string): string {
  const eq = arg.indexOf("=");
  return eq === -1 ? arg : arg.slice(0, eq);
}

async function handleNew(rawArgs: readonly string[], io: CliIo): Promise<number> {
  const args = expandShortFlags(rawArgs, new Set(["p"]));
  const known = [
    "--directory",
    "--template",
    "--transform",
    "--package-manager",
    "-p",
    "--skip-install",
    "-s",
    "--skip-git",
    "-g",
    "--skip-tests",
    "-t",
    "--dry-run",
    "-d",
    "--help",
    "-h",
  ];

  let name: string | undefined;
  let directory: string | undefined;
  let template: ProjectTemplate | undefined;
  let transform = false;
  let packageManager: PackageManager | undefined;
  let skipInstall = false;
  let skipGit = false;
  let skipTests = false;
  let dryRun = false;
  let positionalOnly = false;

  for (let i = 0; i < args.length; i += 1) {
    const arg = args[i]!;
    if (!positionalOnly) {
      if (arg === "--") {
        positionalOnly = true;
        continue;
      }
      if (arg === "-h" || arg === "--help") {
        io.stdout(COMMAND_HELP.new!);
        return 0;
      }
      if (arg === "--directory" || arg.startsWith("--directory=")) {
        const res = readFlagValue(args, i, "--directory");
        directory = res.value;
        i = res.nextIndex;
        continue;
      }
      if (arg === "--template" || arg.startsWith("--template=")) {
        const res = readFlagValue(args, i, "--template");
        template = assertEnumChoice("--template", res.value, TEMPLATES);
        i = res.nextIndex;
        continue;
      }
      if (arg === "--transform") {
        transform = true;
        continue;
      }
      if (arg === "-p" || arg === "--package-manager" || arg.startsWith("--package-manager=")) {
        const res = readFlagValue(args, i, "--package-manager");
        packageManager = assertEnumChoice("--package-manager", res.value, PACKAGE_MANAGERS);
        i = res.nextIndex;
        continue;
      }
      if (arg === "-s" || arg === "--skip-install") {
        skipInstall = true;
        continue;
      }
      if (arg === "-g" || arg === "--skip-git") {
        skipGit = true;
        continue;
      }
      if (arg === "-t" || arg === "--skip-tests") {
        skipTests = true;
        continue;
      }
      if (arg === "-d" || arg === "--dry-run") {
        dryRun = true;
        continue;
      }
      if (arg.startsWith("-")) {
        throw unknownFlagError(flagName(arg), known);
      }
    }
    if (name !== undefined) {
      throw new CliUsageError(`Unexpected argument "${arg}".`);
    }
    name = arg;
  }

  if (!name) {
    throw new CliUsageError("Missing project name.\n\n" + COMMAND_HELP.new!);
  }

  await scaffoldProject(
    {
      name,
      directory,
      template,
      transform,
      packageManager,
      skipInstall,
      skipGit,
      skipTests,
      dryRun,
    },
    io,
  );
  return 0;
}

async function handleGenerate(rawArgs: readonly string[], io: CliIo): Promise<number> {
  const args = expandShortFlags(rawArgs, new Set(["c"]));
  const known = [
    "--path",
    "--flat",
    "--no-flat",
    "--spec",
    "--no-spec",
    "--transform",
    "--no-transform",
    "--skip-import",
    "--dry-run",
    "-d",
    "--config",
    "-c",
    "--help",
    "-h",
  ];

  let schematicRaw: string | undefined;
  let name: string | undefined;
  let path: string | undefined;
  let flat: boolean | undefined;
  let spec: boolean | undefined;
  let transform: boolean | undefined;
  let skipImport = false;
  let dryRun = false;
  let configPath: string | undefined;
  let positionalOnly = false;

  for (let i = 0; i < args.length; i += 1) {
    const arg = args[i]!;
    if (!positionalOnly) {
      if (arg === "--") {
        positionalOnly = true;
        continue;
      }
      if (arg === "-h" || arg === "--help") {
        io.stdout(COMMAND_HELP.generate!);
        return 0;
      }
      if (arg === "--path" || arg.startsWith("--path=")) {
        const res = readFlagValue(args, i, "--path");
        path = res.value;
        i = res.nextIndex;
        continue;
      }
      if (arg === "--flat") {
        flat = true;
        continue;
      }
      if (arg === "--no-flat") {
        flat = false;
        continue;
      }
      if (arg === "--spec") {
        spec = true;
        continue;
      }
      if (arg === "--no-spec") {
        spec = false;
        continue;
      }
      if (arg === "--transform") {
        transform = true;
        continue;
      }
      if (arg === "--no-transform") {
        transform = false;
        continue;
      }
      if (arg === "--skip-import") {
        skipImport = true;
        continue;
      }
      if (arg === "-d" || arg === "--dry-run") {
        dryRun = true;
        continue;
      }
      if (arg === "-c" || arg === "--config" || arg.startsWith("--config=")) {
        const res = readFlagValue(args, i, "--config");
        configPath = res.value;
        i = res.nextIndex;
        continue;
      }
      if (arg.startsWith("-")) {
        throw unknownFlagError(flagName(arg), known);
      }
    }
    if (schematicRaw === undefined) {
      schematicRaw = arg;
    } else if (name === undefined) {
      name = arg;
    } else {
      throw new CliUsageError(`Unexpected argument "${arg}".`);
    }
  }

  if (!schematicRaw || !name) {
    throw new CliUsageError("Expected <schematic> and <name>.\n\n" + COMMAND_HELP.generate!);
  }

  const schematic = SCHEMATIC_ALIASES[schematicRaw.toLowerCase()];
  if (!schematic) {
    const hint = suggestClosest(schematicRaw, Object.keys(SCHEMATIC_ALIASES));
    throw new CliUsageError(
      hint
        ? `Unknown schematic "${schematicRaw}". Did you mean "${hint}"?`
        : `Unknown schematic "${schematicRaw}". Run "sunx generate --help" to list valid schematics.`,
    );
  }

  await generateSchematic(
    {
      schematic,
      name,
      path,
      flat,
      spec,
      transform,
      skipImport,
      dryRun,
      configPath,
    },
    io,
  );
  return 0;
}

async function handleStart(
  rawArgs: readonly string[],
  defaultWatch: boolean,
  io: CliIo,
): Promise<number> {
  const args = expandShortFlags(rawArgs, new Set(["c"]));
  const known = [
    "--watch",
    "-w",
    "--hot",
    "--debug",
    "-d",
    "--port",
    "--env-file",
    "--config",
    "-c",
    "--help",
    "-h",
  ];

  let watch = defaultWatch;
  let hot = false;
  let debug: boolean | string | undefined;
  let port: number | undefined;
  const envFiles: string[] = [];
  let configPath: string | undefined;
  const appArgs: string[] = [];

  for (let i = 0; i < args.length; i += 1) {
    const arg = args[i]!;
    if (arg === "--") {
      appArgs.push(...args.slice(i + 1));
      break;
    }
    if (arg === "-h" || arg === "--help") {
      io.stdout(COMMAND_HELP[defaultWatch ? "dev" : "start"]!);
      return 0;
    }
    if (arg === "-w" || arg === "--watch") {
      watch = true;
      continue;
    }
    if (arg === "--hot") {
      hot = true;
      continue;
    }
    if (arg === "-d" || arg === "--debug" || arg.startsWith("--debug=")) {
      if (arg.startsWith("--debug=")) {
        const value = arg.slice("--debug=".length);
        debug = value.length > 0 ? value : true;
      } else {
        const next = args[i + 1];
        if (next !== undefined && !next.startsWith("-")) {
          debug = next;
          i += 1;
        } else {
          debug = true;
        }
      }
      continue;
    }
    if (arg === "--port" || arg.startsWith("--port=")) {
      const res = readFlagValue(args, i, "--port");
      port = parsePositiveInt("--port", res.value);
      i = res.nextIndex;
      continue;
    }
    if (arg === "--env-file" || arg.startsWith("--env-file=")) {
      const res = readFlagValue(args, i, "--env-file");
      envFiles.push(res.value);
      i = res.nextIndex;
      continue;
    }
    if (arg === "-c" || arg === "--config" || arg.startsWith("--config=")) {
      const res = readFlagValue(args, i, "--config");
      configPath = res.value;
      i = res.nextIndex;
      continue;
    }
    if (arg.startsWith("-")) {
      throw unknownFlagError(flagName(arg), known);
    }
    throw new CliUsageError(`Unexpected argument "${arg}". Pass app arguments after "--".`);
  }

  return startProject(
    {
      watch,
      hot,
      debug,
      port,
      envFiles: envFiles.length > 0 ? envFiles : undefined,
      configPath,
      appArgs: appArgs.length > 0 ? appArgs : undefined,
    },
    io,
  );
}

async function handleBuild(rawArgs: readonly string[], io: CliIo): Promise<number> {
  const args = expandShortFlags(rawArgs, new Set(["c"]));
  const known = [
    "--compile",
    "--no-compile",
    "--aot",
    "--no-aot",
    "--trim",
    "--no-trim",
    "--bytecode",
    "--no-bytecode",
    "--minify",
    "--no-minify",
    "--sourcemap",
    "--target",
    "--outdir",
    "--external",
    "--transform",
    "--no-transform",
    "--config",
    "-c",
    "--help",
    "-h",
  ];

  let compile: boolean | undefined;
  let aot: boolean | undefined;
  let trim: boolean | undefined;
  let bytecode: boolean | undefined;
  let minify: boolean | undefined;
  let sourcemap: SourcemapMode | undefined;
  let target: string | undefined;
  let outdir: string | undefined;
  const external: string[] = [];
  let transform: boolean | undefined;
  let configPath: string | undefined;

  for (let i = 0; i < args.length; i += 1) {
    const arg = args[i]!;
    if (arg === "-h" || arg === "--help") {
      io.stdout(COMMAND_HELP.build!);
      return 0;
    }
    if (arg === "--compile") {
      compile = true;
      continue;
    }
    if (arg === "--no-compile") {
      compile = false;
      continue;
    }
    if (arg === "--aot") {
      aot = true;
      continue;
    }
    if (arg === "--no-aot") {
      aot = false;
      continue;
    }
    if (arg === "--trim") {
      trim = true;
      continue;
    }
    if (arg === "--no-trim") {
      trim = false;
      continue;
    }
    if (arg === "--bytecode") {
      bytecode = true;
      continue;
    }
    if (arg === "--no-bytecode") {
      bytecode = false;
      continue;
    }
    if (arg === "--minify") {
      minify = true;
      continue;
    }
    if (arg === "--no-minify") {
      minify = false;
      continue;
    }
    if (arg === "--sourcemap") {
      const next = args[i + 1];
      if (next !== undefined && !next.startsWith("-")) {
        sourcemap = assertEnumChoice("--sourcemap", next, SOURCEMAPS);
        i += 1;
      } else {
        sourcemap = "linked";
      }
      continue;
    }
    if (arg.startsWith("--sourcemap=")) {
      const value = arg.slice("--sourcemap=".length);
      sourcemap = assertEnumChoice("--sourcemap", value, SOURCEMAPS);
      continue;
    }
    if (arg === "--target" || arg.startsWith("--target=")) {
      const res = readFlagValue(args, i, "--target");
      target = res.value;
      i = res.nextIndex;
      continue;
    }
    if (arg === "--outdir" || arg.startsWith("--outdir=")) {
      const res = readFlagValue(args, i, "--outdir");
      outdir = res.value;
      i = res.nextIndex;
      continue;
    }
    if (arg === "--external" || arg.startsWith("--external=")) {
      const res = readFlagValue(args, i, "--external");
      external.push(res.value);
      i = res.nextIndex;
      continue;
    }
    if (arg === "--transform") {
      transform = true;
      continue;
    }
    if (arg === "--no-transform") {
      transform = false;
      continue;
    }
    if (arg === "-c" || arg === "--config" || arg.startsWith("--config=")) {
      const res = readFlagValue(args, i, "--config");
      configPath = res.value;
      i = res.nextIndex;
      continue;
    }
    if (arg.startsWith("-")) {
      throw unknownFlagError(flagName(arg), known);
    }
    throw new CliUsageError(`Unexpected argument "${arg}".`);
  }

  await buildProject(
    {
      compile,
      aot,
      trim,
      bytecode,
      minify,
      sourcemap,
      target,
      outdir,
      external: external.length > 0 ? external : undefined,
      transform,
      configPath,
    },
    io,
  );
  return 0;
}

/** Runs the Sunx CLI programmatically with injectable I/O, returning a POSIX exit code. */
export async function runCli(
  argv: readonly string[],
  io: CliIo = createProcessIo(),
): Promise<number> {
  const colors = createColors(io.env, "stderr");
  try {
    if (argv.length === 0) {
      io.stdout(ROOT_HELP);
      return 0;
    }
    const first = argv[0]!;
    if (first === "-h" || first === "--help") {
      io.stdout(ROOT_HELP);
      return 0;
    }
    if (first === "-v" || first === "--version") {
      io.stdout(CLI_VERSION);
      return 0;
    }

    const command = COMMAND_ALIASES[first.toLowerCase()];
    const rest = argv.slice(1);
    if (!command) {
      const hint = suggestClosest(first, Object.keys(COMMAND_ALIASES));
      throw new CliUsageError(
        hint
          ? `Unknown command "${first}". Did you mean "${hint}"?`
          : `Unknown command "${first}". Run "sunx --help" for usage.`,
      );
    }

    switch (command) {
      case "help": {
        const topic = rest[0] ? COMMAND_ALIASES[rest[0].toLowerCase()] : undefined;
        if (rest[0] && !topic) {
          throw new CliUsageError(`Unknown command "${rest[0]}". Run "sunx --help" for usage.`);
        }
        io.stdout(topic && COMMAND_HELP[topic] ? COMMAND_HELP[topic]! : ROOT_HELP);
        return 0;
      }
      case "new":
        return await handleNew(rest, io);
      case "generate":
        return await handleGenerate(rest, io);
      case "start":
        return await handleStart(rest, false, io);
      case "dev":
        return await handleStart(rest, true, io);
      case "build":
        return await handleBuild(rest, io);
      case "info":
        if (rest.length > 0 && (rest[0] === "-h" || rest[0] === "--help")) {
          io.stdout(COMMAND_HELP.info!);
          return 0;
        }
        if (rest.length > 0) {
          throw new CliUsageError(`Unexpected argument "${rest[0]}". "sunx info" takes no flags.`);
        }
        await printEnvironmentInfo(io);
        return 0;
    }
  } catch (err) {
    if (err instanceof CliError) {
      io.stderr(`${colors.red("Error:")} ${err.message}`);
      return err.exitCode;
    }
    const message = err instanceof Error ? err.message : String(err);
    io.stderr(`${colors.red("Unexpected error:")} ${message}`);
    return 1;
  }
}

if (import.meta.main) {
  process.exitCode = await runCli(Bun.argv.slice(2));
}
