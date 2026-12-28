import { expect, test } from "bun:test";
import * as cliPkg from "../index.ts";
import pkgJson from "../package.json";

const RUNTIME_EXPORTS = [
  "CLI_VERSION",
  "CliConfigError",
  "CliError",
  "CliScaffoldError",
  "CliUsageError",
  "FEATURE_CATALOG",
  "addFeatures",
  "buildProject",
  "collectEnvironmentInfo",
  "createProcessIo",
  "defineConfig",
  "generateSchematic",
  "inspectProjectGraph",
  "inspectProjectRoutes",
  "loadCliConfig",
  "printEnvironmentInfo",
  "registerInAppModule",
  "runCli",
  "runDoctor",
  "scaffoldProject",
  "startProject",
].sort();

test("@sunxjs/cli runtime public API is fixed with no default export", () => {
  expect(Object.keys(cliPkg).sort()).toEqual(RUNTIME_EXPORTS);
  expect((cliPkg as Record<string, unknown>).default).toBeUndefined();
  expect(cliPkg.CLI_VERSION).toBe(pkgJson.version);
});

test("CLI error classes preserve names, inheritance, exit codes, and causes", () => {
  const cause = new Error("root");
  const base = new cliPkg.CliError("base", 2, { cause });
  const usage = new cliPkg.CliUsageError("usage", { cause });
  const config = new cliPkg.CliConfigError("config", { cause });
  const scaffold = new cliPkg.CliScaffoldError("scaffold", { cause });

  const all = [base, usage, config, scaffold];
  for (const err of all) {
    expect(err).toBeInstanceOf(Error);
    expect(err).toBeInstanceOf(cliPkg.CliError);
  }
  expect(all.map((e) => e.name)).toEqual([
    "CliError",
    "CliUsageError",
    "CliConfigError",
    "CliScaffoldError",
  ]);
  expect(base.exitCode).toBe(2);
  expect(usage.exitCode).toBe(1);
  expect(config.cause).toBe(cause);
  expect(scaffold.cause).toBe(cause);
});
