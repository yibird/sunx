import { assertEnumChoice, expandShortFlags, readFlagValue, unknownFlagError } from "../args.ts";
import { scaffoldProject, type PackageManager } from "../commands/new.ts";
import { CliUsageError } from "../errors.ts";
import type { CliIo } from "../io.ts";
import type { ProjectTemplate } from "../templates/types.ts";
import { COMMAND_HELP } from "../help.ts";
import { flagName } from "./shared.ts";

const PACKAGE_MANAGERS: readonly PackageManager[] = ["bun", "pnpm", "npm", "yarn"];
const TEMPLATES: readonly ProjectTemplate[] = ["standard", "minimal"];

export async function handleNew(rawArgs: readonly string[], io: CliIo): Promise<number> {
  const args = expandShortFlags(rawArgs, new Set(["p"]));
  const known = [
    "--directory",
    "--template",
    "--transform",
    "--no-transform",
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
  let transform = true;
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
      if (arg === "--no-transform") {
        transform = false;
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
