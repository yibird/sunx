#!/usr/bin/env bun
import { printEnvironmentInfo } from "./commands/info.ts";
import { CliError, CliUsageError } from "./errors.ts";
import { createColors, createProcessIo, type CliIo } from "./io.ts";
import { suggestClosest } from "./suggest.ts";
import { CLI_VERSION } from "./version.ts";
import { COMMAND_ALIASES, ROOT_HELP, COMMAND_HELP } from "./help.ts";
import { handleNew } from "./flags/new.ts";
import { handleGenerate } from "./flags/generate.ts";
import { handleStart } from "./flags/start.ts";
import { handleBuild } from "./flags/build.ts";
import { handleAdd } from "./flags/add.ts";
import { handleRoutes } from "./flags/routes.ts";
import { handleGraph } from "./flags/graph.ts";
import { handleDoctor } from "./flags/doctor.ts";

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
      case "add":
        return await handleAdd(rest, io);
      case "generate":
        return await handleGenerate(rest, io);
      case "routes":
        return await handleRoutes(rest, io);
      case "graph":
        return await handleGraph(rest, io);
      case "doctor":
        return await handleDoctor(rest, io);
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
