import { existsSync } from "node:fs";
import { join, resolve } from "node:path";

const repoRoot = resolve(import.meta.dir, "..");

const EXACT_MAP: Record<string, string> = {
  "@sunxjs/core": join(repoRoot, "packages/core/dist/index.js"),
  "@sunxjs/http": join(repoRoot, "packages/http/dist/index.js"),
  "@sunxjs/http/client": join(repoRoot, "packages/http/dist/src/client.js"),
  "@sunxjs/http/pubsub": join(repoRoot, "packages/http/dist/src/ws/pubsub.js"),
  "@sunxjs/http/hmr": join(repoRoot, "packages/http/dist/src/hmr.js"),
  "@sunxjs/http/cluster": join(repoRoot, "packages/http/dist/src/cluster.js"),
  "@sunxjs/http-cors": join(repoRoot, "middlewares/cors/dist/index.js"),
  "@sunxjs/http-helmet": join(repoRoot, "middlewares/helmet/dist/index.js"),
  "@sunxjs/http-rate-limit": join(repoRoot, "middlewares/rate-limit/dist/index.js"),
  "@sunxjs/openapi": join(repoRoot, "packages/open-api/dist/index.js"),
  "@sunxjs/schedule": join(repoRoot, "packages/schedule/dist/index.js"),
  "@sunxjs/devtools": join(repoRoot, "packages/devtools/dist/index.js"),
  "@sunxjs/mcp": join(repoRoot, "packages/mcp/dist/index.js"),
  zod: join(repoRoot, "packages/http/node_modules/zod/index.js"),
};

Bun.plugin({
  name: "sunx-examples-workspace-resolve",
  setup(build) {
    build.onResolve({ filter: /^(@sunxjs\/|zod$)/ }, (args) => {
      const target = EXACT_MAP[args.path];
      if (target && existsSync(target)) {
        return { path: target };
      }
      return undefined;
    });
  },
});
