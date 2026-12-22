export { CLI_VERSION } from "./src/version.ts";

export { defineConfig, loadCliConfig } from "./src/config.ts";
export type {
  ResolvedCliConfig,
  SourcemapMode,
  SunxBuildConfig,
  SunxCliConfig,
  SunxGenerateConfig,
  SunxStartConfig,
} from "./src/config.ts";

export { createProcessIo } from "./src/io.ts";
export type { CliIo } from "./src/io.ts";

export { scaffoldProject } from "./src/commands/new.ts";
export type {
  PackageManager,
  ScaffoldProjectOptions,
  ScaffoldProjectResult,
} from "./src/commands/new.ts";

export { generateSchematic } from "./src/commands/generate/index.ts";
export { registerInAppModule } from "./src/commands/generate/registration.ts";
export type {
  GenerateSchematicOptions,
  GenerateSchematicResult,
  SchematicKind,
} from "./src/commands/generate/index.ts";

export { startProject } from "./src/commands/start.ts";
export type { StartProjectOptions } from "./src/commands/start.ts";

export { buildProject } from "./src/commands/build.ts";
export type { BuildProjectOptions, BuildProjectResult } from "./src/commands/build.ts";

export { collectEnvironmentInfo, printEnvironmentInfo } from "./src/commands/info.ts";
export type { EnvironmentInfo } from "./src/commands/info.ts";

export { runCli } from "./src/cli.ts";

export { CliConfigError, CliError, CliScaffoldError, CliUsageError } from "./src/errors.ts";
