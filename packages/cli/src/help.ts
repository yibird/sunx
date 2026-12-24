type CommandName = "new" | "generate" | "start" | "dev" | "build" | "info" | "help";

export const COMMAND_ALIASES: Readonly<Record<string, CommandName>> = {
  new: "new",
  n: "new",
  generate: "generate",
  g: "generate",
  start: "start",
  dev: "dev",
  build: "build",
  info: "info",
  i: "info",
  help: "help",
};

export const ROOT_HELP = `Usage: sunx <command> [options]

Create:
  new, n <name>              Create a new Sunx project (e.g. bunx @sunxjs/cli new my-app)
  generate, g <type> <name>  Generate Feature-First files and register modules

Run:
  start                      Run the app directly with Bun (no compile step)
  dev                        Alias for "sunx start --watch"
  build                      Bundle with Bun.build or compile a single executable

Other:
  info, i                    Show OS, Bun, CLI, and @sunxjs/* package versions
  help [command]             Show help for a command

Global flags:
  -h, --help                 Show help
  -v, --version              Show CLI version`;

export const COMMAND_HELP: Readonly<Record<string, string>> = {
  new: `Usage: sunx new <name> [options]

Options:
  --directory <dir>          Target directory (default: ./<folder-name>)
  --template <name>          standard (default) or minimal
  --transform                Enable @sunxjs/transform/preload (default)
  --no-transform             Disable @sunxjs/transform/preload (use explicit @Injectable)
  -p, --package-manager <pm> bun (default), pnpm, npm, or yarn
  -s, --skip-install         Skip installing dependencies
  -g, --skip-git             Skip running git init
  -t, --skip-tests           Do not generate test files
  -d, --dry-run              Preview planned files without writing
  -h, --help                 Show help`,

  generate: `Usage: sunx generate <schematic> <name> [options]

Schematics:
  resource, res              Full Feature-First CRUD module + e2e test
  module, mo                 Module registered in app.module.ts
  controller, co             HTTP controller
  service, s, provider       Injectable service
  repository, repo, r        Injectable repository
  middleware, mi             HTTP middleware factory

Options:
  --path <dir>               Custom directory under the project root
  --[no-]flat                Write flat files instead of a subdirectory
  --[no-]spec                Generate e2e test file (resource only)
  --[no-]transform           Omit @Injectable annotations
  --skip-import              Do not edit src/app.module.ts
  -d, --dry-run              Preview files without writing
  -c, --config <file>        Path to sunx.config.ts / sunx.json
  -h, --help                 Show help`,

  start: `Usage: sunx start [options] [-- <app-args>]

Options:
  -w, --watch                Restart on file changes (bun --watch)
  --hot                      Reload modules in place (bun --hot)
  -d, --debug[=host:port]    Start Bun inspector
  --port <n>                 Set PORT environment variable
  --env-file <file>          Load an env file (repeatable)
  -c, --config <file>        Path to sunx.config.ts / sunx.json
  -h, --help                 Show help`,

  dev: `Usage: sunx dev [options] [-- <app-args>]

Alias for "sunx start --watch".`,

  build: `Usage: sunx build [options]

Options:
  --[no-]compile             Compile a standalone executable
  --[no-]aot                 Compile to native machine code via Bun 1.5 AOT (implies --compile)
  --[no-]trim                Strip unused exports before compiling (with --compile / --aot)
  --[no-]bytecode            Precompile bytecode (with --compile)
  --[no-]minify              Minify whitespace/syntax (keeps class names)
  --sourcemap[=mode]         none (default), linked, external, or inline
  --target <target>          bun (default) or bun-<os>-<arch> (with --compile)
  --outdir <dir>             Output directory (default: dist)
  --external <pkg>           Keep package external (repeatable)
  --[no-]transform           Enable/disable @sunxjs/transform plugin
  -c, --config <file>        Path to sunx.config.ts / sunx.json
  -h, --help                 Show help`,

  info: `Usage: sunx info

Prints OS, CPU architecture, Bun version, @sunxjs/cli version, active config path,
and resolved @sunxjs/* versions in the current project.`,
};
