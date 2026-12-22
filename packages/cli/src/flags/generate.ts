import { expandShortFlags, readFlagValue, unknownFlagError } from "../args.ts";
import { generateSchematic, type SchematicKind } from "../commands/generate/index.ts";
import { CliUsageError } from "../errors.ts";
import type { CliIo } from "../io.ts";
import { suggestClosest } from "../suggest.ts";
import { COMMAND_HELP } from "../help.ts";
import { flagName } from "./shared.ts";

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

export async function handleGenerate(rawArgs: readonly string[], io: CliIo): Promise<number> {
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
