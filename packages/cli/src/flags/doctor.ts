import { COMMAND_HELP } from "../help.ts";
import { CliUsageError } from "../errors.ts";
import type { CliIo } from "../io.ts";
import { runDoctor } from "../commands/doctor.ts";
import { readFlagValue } from "./shared.ts";

export async function handleDoctor(rest: readonly string[], io: CliIo): Promise<number> {
  let json = false;
  let configPath: string | undefined;

  for (let i = 0; i < rest.length; i++) {
    const arg = rest[i]!;
    if (arg === "-h" || arg === "--help") {
      io.stdout(COMMAND_HELP.doctor!);
      return 0;
    }
    if (arg === "--json") {
      json = true;
      continue;
    }
    if (arg === "-c" || arg === "--config" || arg.startsWith("--config=")) {
      const parsed = readFlagValue(rest, i, arg);
      configPath = parsed.value;
      i = parsed.next;
      continue;
    }
    throw new CliUsageError(`Unknown option "${arg}" for "sunx doctor".`);
  }

  const report = await runDoctor({ json, configPath }, io);
  return report.ok ? 0 : 1;
}
