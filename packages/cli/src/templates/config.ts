import { DEFAULT_BUN_TYPES_RANGE, DEFAULT_SUNX_RANGE, DEFAULT_ZOD_RANGE } from "../version.ts";
import type { ProjectTemplateOptions } from "./types.ts";

export function renderPackageJson(options: ProjectTemplateOptions): string {
  const isStandard = options.template === "standard";
  const dependencies: Record<string, string> = {
    "@sunxjs/core": DEFAULT_SUNX_RANGE,
    "@sunxjs/http": DEFAULT_SUNX_RANGE,
  };
  if (isStandard) {
    dependencies["@sunxjs/http-cors"] = DEFAULT_SUNX_RANGE;
    dependencies["@sunxjs/http-health"] = DEFAULT_SUNX_RANGE;
    dependencies["@sunxjs/http-helmet"] = DEFAULT_SUNX_RANGE;
    dependencies["@sunxjs/logger"] = DEFAULT_SUNX_RANGE;
    dependencies.zod = DEFAULT_ZOD_RANGE;
  }

  const devDependencies: Record<string, string> = {
    "@sunxjs/cli": DEFAULT_SUNX_RANGE,
    "@types/bun": DEFAULT_BUN_TYPES_RANGE,
  };
  if (options.transform) {
    devDependencies["@sunxjs/transform"] = DEFAULT_SUNX_RANGE;
  }

  const pkg = {
    name: options.packageName,
    version: "0.1.0",
    private: true,
    type: "module",
    engines: {
      bun: ">=1.5.0",
    },
    scripts: {
      start: "sunx start",
      dev: "sunx start --watch",
      debug: "sunx start --watch --debug",
      build: "sunx build",
      "build:compile": "sunx build --compile --minify --bytecode",
      "start:prod": "bun dist/main.js",
      fmt: "bun fmt",
      lint: "bun lint --max-warnings 0",
      typecheck: "bun check",
      test: "bun test",
    },
    dependencies,
    devDependencies,
  };
  return `${JSON.stringify(pkg, null, 2)}\n`;
}

export function renderTsconfig(): string {
  return [
    "{",
    '  "compilerOptions": {',
    '    "lib": ["ESNext"],',
    '    "target": "ESNext",',
    '    "module": "Preserve",',
    '    "moduleDetection": "force",',
    '    "types": ["bun"],',
    '    "moduleResolution": "bundler",',
    '    "allowImportingTsExtensions": true,',
    '    "verbatimModuleSyntax": true,',
    '    "noEmit": true,',
    '    "strict": true,',
    '    "skipLibCheck": true,',
    '    "noFallthroughCasesInSwitch": true,',
    '    "noUncheckedIndexedAccess": true,',
    '    "noImplicitOverride": true',
    "  },",
    '  "include": ["src", "test", "sunx.config.ts"]',
    "}",
    "",
  ].join("\n");
}

export function renderBunfig(transform: boolean): string {
  const lines: string[] = [];
  if (transform) {
    lines.push('preload = ["@sunxjs/transform/preload"]', "");
  }
  lines.push("[test]");
  if (transform) {
    lines.push('preload = ["@sunxjs/transform/preload"]');
  }
  lines.push("timeout = 10000", "");
  lines.push(
    "[fmt]",
    'ignorePatterns = ["**/node_modules/**", "**/dist/**", "bun.lock", "**/*.md"]',
    "printWidth = 100",
    "tabWidth = 2",
    "useTabs = false",
    "semi = true",
    "singleQuote = false",
    'trailingComma = "all"',
    'arrowParens = "always"',
    'endOfLine = "lf"',
    "",
    "[lint]",
    "typeAware = false",
    'ignorePatterns = ["**/node_modules/**", "**/dist/**", "bun.lock"]',
    "",
    "[lint.categories]",
    'correctness = "error"',
    "",
    "[lint.rules]",
    '"no-debugger" = "error"',
    '"no-var" = "error"',
    '"no-eval" = "error"',
    '"eqeqeq" = ["error", "smart"]',
    "",
  );
  return lines.join("\n");
}

export function renderSunxConfig(transform: boolean): string {
  const lines = [
    'import { defineConfig } from "@sunxjs/cli";',
    "",
    "export default defineConfig({",
    '  sourceRoot: "src",',
    '  entryFile: "main",',
  ];
  if (transform) {
    lines.push("  transform: true,");
  }
  lines.push("  generate: {", "    flat: false,", "    spec: true,", "  },", "});", "");
  return lines.join("\n");
}

export function renderGitignore(): string {
  return [
    "node_modules",
    "dist",
    "coverage",
    ".env",
    ".env.*",
    "!.env.example",
    "*.log",
    ".DS_Store",
    "",
  ].join("\n");
}

export function renderReadme(options: ProjectTemplateOptions): string {
  const pm = options.packageManager;
  const run = pm === "npm" ? "npm run" : `${pm} run`;
  const testCmd = pm === "bun" ? "bun test" : `${run} test`;
  return [
    `# ${options.packageName}`,
    "",
    "Built with [Sunx](https://yibird.github.io/sunx/) on Bun.",
    "",
    "## Scripts",
    "",
    "```bash",
    `${run} dev            # Start with hot restart (bun --watch)`,
    `${run} start          # Start once`,
    `${testCmd}       # Run tests (zero-port app.inject())`,
    `${run} typecheck      # Type-check with bun check`,
    `${run} lint           # Lint with bun lint`,
    `${run} fmt            # Format with bun fmt`,
    `${run} build          # Bundle to dist/main.js`,
    `${run} build:compile  # Compile standalone executable`,
    "```",
    "",
    "## Generate Code",
    "",
    "```bash",
    "sunx generate resource orders",
    "sunx generate service billing",
    "sunx generate controller health",
    "```",
    "",
  ].join("\n");
}
