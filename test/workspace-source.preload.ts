import { existsSync } from "node:fs";
import { join, resolve } from "node:path";

const repoRoot = resolve(import.meta.dir, "..");

const SOURCE_MAP: Record<string, string> = {
  "@sunxjs/core": join(repoRoot, "packages/core/index.ts"),
  "@sunxjs/core/internal": join(repoRoot, "packages/core/src/internal/index.ts"),
  "@sunxjs/http": join(repoRoot, "packages/http/index.ts"),
  "@sunxjs/http/client": join(repoRoot, "packages/http/src/client.ts"),
  "@sunxjs/http/pubsub": join(repoRoot, "packages/http/src/ws/pubsub.ts"),
  "@sunxjs/http/hmr": join(repoRoot, "packages/http/src/hmr.ts"),
  "@sunxjs/http/cluster": join(repoRoot, "packages/http/src/cluster.ts"),
  "@sunxjs/idempotency": join(repoRoot, "packages/idempotency/index.ts"),
  "@sunxjs/devtools": join(repoRoot, "packages/devtools/index.ts"),
  "@sunxjs/mcp": join(repoRoot, "packages/mcp/index.ts"),
  "@sunxjs/openapi": join(repoRoot, "packages/open-api/index.ts"),
  "@sunxjs/schedule": join(repoRoot, "packages/schedule/index.ts"),
  "@sunxjs/queue": join(repoRoot, "packages/queue/index.ts"),
  "@sunxjs/queue/redis": join(repoRoot, "packages/queue/src/drivers/redis/index.ts"),
  "@sunxjs/auth": join(repoRoot, "packages/auth/index.ts"),
  "@sunxjs/cache": join(repoRoot, "packages/cache/index.ts"),
  "@sunxjs/storage": join(repoRoot, "packages/storage/index.ts"),
  "@sunxjs/email": join(repoRoot, "packages/email/index.ts"),
  "@sunxjs/email/webhook": join(repoRoot, "packages/email/src/transports/webhook.ts"),
  "@sunxjs/logger": join(repoRoot, "packages/logger/index.ts"),
  "@sunxjs/http-cors": join(repoRoot, "middlewares/cors/index.ts"),
  "@sunxjs/http-helmet": join(repoRoot, "middlewares/helmet/index.ts"),
  "@sunxjs/http-rate-limit": join(repoRoot, "middlewares/rate-limit/index.ts"),
  "@sunxjs/http-webhook": join(repoRoot, "middlewares/webhook/index.ts"),
  zod: join(repoRoot, "packages/http/node_modules/zod/index.js"),
};

Bun.plugin({
  name: "sunx-workspace-source-resolve",
  setup(build) {
    build.onResolve({ filter: /^(@sunxjs\/|zod$)/ }, (args) => {
      const target = SOURCE_MAP[args.path];
      if (target && existsSync(target)) {
        return { path: target };
      }
      return undefined;
    });
  },
});
