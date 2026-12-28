import { COMMAND_HELP } from "../help.ts";
import { CliUsageError } from "../errors.ts";
import type { CliIo } from "../io.ts";
import { addFeatures } from "../commands/add.ts";
import { readFlagValue } from "./shared.ts";

export async function handleAdd(rest: readonly string[], io: CliIo): Promise<number> {
  const features: string[] = [];
  let list = false;
  let dryRun = false;
  let skipInstall = false;
  let configPath: string | undefined;

  for (let i = 0; i < rest.length; i++) {
    const arg = rest[i]!;
    if (arg === "-h" || arg === "--help") {
      io.stdout(COMMAND_HELP.add!);
      return 0;
    }
    if (arg === "--list" || arg === "-l") {
      list = true;
      continue;
    }
    if (arg === "--dry-run" || arg === "-d") {
      dryRun = true;
      continue;
    }
    if (arg === "--skip-install") {
      skipInstall = true;
      continue;
    }
    if (arg === "-c" || arg === "--config" || arg.startsWith("--config=")) {
      const parsed = readFlagValue(rest, i, arg);
      configPath = parsed.value;
      i = parsed.next;
      continue;
    }
    if (arg.startsWith("-")) {
      throw new CliUsageError(`Unknown option "${arg}" for "sunx add".`);
    }
    features.push(arg);
  }

  await addFeatures({ features, list, dryRun, skipInstall, configPath }, io);
  return 0;
}
