import { assertEnumChoice, expandShortFlags, readFlagValue, unknownFlagError } from "../args.ts";
import { buildProject } from "../commands/build.ts";
import type { SourcemapMode } from "../config.ts";
import { CliUsageError } from "../errors.ts";
import type { CliIo } from "../io.ts";
import { COMMAND_HELP } from "../help.ts";
import { flagName } from "./shared.ts";

const SOURCEMAPS: readonly SourcemapMode[] = ["none", "linked", "external", "inline"];

export async function handleBuild(rawArgs: readonly string[], io: CliIo): Promise<number> {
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
