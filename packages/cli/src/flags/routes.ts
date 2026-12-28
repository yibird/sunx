import { COMMAND_HELP } from "../help.ts";
import { CliUsageError } from "../errors.ts";
import type { CliIo } from "../io.ts";
import { inspectProjectRoutes } from "../commands/routes.ts";
import { readFlagValue } from "./shared.ts";

export async function handleRoutes(rest: readonly string[], io: CliIo): Promise<number> {
  let entry: string | undefined;
  let exportName: string | undefined;
  let json = false;
  let configPath: string | undefined;

  for (let i = 0; i < rest.length; i++) {
    const arg = rest[i]!;
    if (arg === "-h" || arg === "--help") {
      io.stdout(COMMAND_HELP.routes!);
      return 0;
    }
    if (arg === "--json") {
      json = true;
      continue;
    }
    if (arg === "--entry" || arg.startsWith("--entry=")) {
      const parsed = readFlagValue(rest, i, arg);
      entry = parsed.value;
      i = parsed.next;
      continue;
    }
    if (arg === "--export" || arg.startsWith("--export=")) {
      const parsed = readFlagValue(rest, i, arg);
      exportName = parsed.value;
      i = parsed.next;
      continue;
    }
    if (arg === "-c" || arg === "--config" || arg.startsWith("--config=")) {
      const parsed = readFlagValue(rest, i, arg);
      configPath = parsed.value;
      i = parsed.next;
      continue;
    }
    throw new CliUsageError(`Unknown option "${arg}" for "sunx routes".`);
  }

  await inspectProjectRoutes({ entry, exportName, json, configPath }, io);
  return 0;
}
