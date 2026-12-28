import { COMMAND_HELP } from "../help.ts";
import { CliUsageError } from "../errors.ts";
import type { CliIo } from "../io.ts";
import { inspectProjectGraph, type GraphFormat } from "../commands/graph.ts";
import { readFlagValue } from "./shared.ts";

export async function handleGraph(rest: readonly string[], io: CliIo): Promise<number> {
  let entry: string | undefined;
  let exportName: string | undefined;
  let format: GraphFormat = "ascii";
  let configPath: string | undefined;

  for (let i = 0; i < rest.length; i++) {
    const arg = rest[i]!;
    if (arg === "-h" || arg === "--help") {
      io.stdout(COMMAND_HELP.graph!);
      return 0;
    }
    if (arg === "--json") {
      format = "json";
      continue;
    }
    if (arg === "--mermaid") {
      format = "mermaid";
      continue;
    }
    if (arg === "--dot") {
      format = "dot";
      continue;
    }
    if (arg === "--format" || arg.startsWith("--format=")) {
      const parsed = readFlagValue(rest, i, arg);
      if (
        parsed.value !== "ascii" &&
        parsed.value !== "json" &&
        parsed.value !== "mermaid" &&
        parsed.value !== "dot"
      ) {
        throw new CliUsageError(
          `Invalid --format value "${parsed.value}" for "sunx graph". Expected ascii, json, mermaid, or dot.`,
        );
      }
      format = parsed.value;
      i = parsed.next;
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
    throw new CliUsageError(`Unknown option "${arg}" for "sunx graph".`);
  }

  await inspectProjectGraph({ entry, exportName, format, configPath }, io);
  return 0;
}
