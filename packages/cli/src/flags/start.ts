import { expandShortFlags, readFlagValue, unknownFlagError } from "../args.ts";
import { startProject } from "../commands/start.ts";
import { CliUsageError } from "../errors.ts";
import type { CliIo } from "../io.ts";
import { COMMAND_HELP } from "../help.ts";
import { parsePositiveInt, flagName } from "./shared.ts";

export async function handleStart(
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
