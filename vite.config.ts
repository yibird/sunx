import { defineConfig } from "vite-plus";

const SHARED_IGNORES = [
  "**/node_modules/**",
  "**/dist/**",
  "docs/doc_build/**",
  "docs/.rspress/**",
  "coverage/**",
  ".cache/**",
  "bun.lock",
];

export default defineConfig({
  // Powered by Vite+ (`vp staged`), invoked from simple-git-hooks pre-commit
  staged: {
    "*.{ts,tsx,mts,cts,js,jsx,mjs,cjs}": "vp check --fix",
    "*.{json,yml,yaml,toml}": "vp fmt --write",
  },

  // Powered by Oxfmt (`vp fmt`)
  fmt: {
    ignorePatterns: [...SHARED_IGNORES, "**/*.md", "**/*.mdx"],
    printWidth: 100,
    tabWidth: 2,
    useTabs: false,
    semi: true,
    singleQuote: false,
    trailingComma: "all",
    arrowParens: "always",
    proseWrap: "preserve",
    endOfLine: "lf",
    sortPackageJson: false,
  },

  // Powered by Oxlint (`vp lint`)
  lint: {
    ignorePatterns: [...SHARED_IGNORES, "docs/docs/**"],
    categories: {
      correctness: "error",
    },
    rules: {
      "no-debugger": "error",
      "no-var": "error",
      "no-eval": "error",
      eqeqeq: ["error", "smart"],
      "no-control-regex": "off",
      "unicorn/no-new-array": "off",
      "unicorn/no-useless-spread": "off",
      "typescript/ban-ts-comment": [
        "error",
        {
          "ts-ignore": true,
          "ts-expect-error": "allow-with-description",
        },
      ],
    },
    overrides: [
      {
        // Framework runtime source files must use @sunxjs/core Logger instead of global console
        files: ["packages/*/index.ts", "packages/*/src/**/*.ts"],
        rules: {
          "no-console": "error",
        },
      },
      {
        // Explicit console transports and CLI entrypoints are allowed to write to console
        files: [
          "packages/core/src/logger.ts",
          "packages/logger/src/transports/console.ts",
          "packages/open-api/src/cli.ts",
        ],
        rules: {
          "no-console": "off",
        },
      },
      {
        // Tests intentionally construct non-Promise thenables and type-only assertions
        files: [
          "packages/*/test/**/*.ts",
          "packages/*/examples/**/*.{ts,tsx}",
          "packages/*/bench/**/*.ts",
          "scripts/**/*.ts",
        ],
        rules: {
          "no-console": "off",
          "unicorn/no-thenable": "off",
        },
      },
    ],
  },
});
