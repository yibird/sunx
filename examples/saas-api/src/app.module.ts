import { defineModule, Injectable } from "@sunxjs/core";
import { defineController, HttpModule } from "@sunxjs/http";
import { cors } from "@sunxjs/http-cors";
import { helmet } from "@sunxjs/http-helmet";
import { rateLimit } from "@sunxjs/http-rate-limit";
import { OpenApiModule } from "@sunxjs/openapi";
import { MemoryScheduleLock, ScheduleModule, Scheduler } from "@sunxjs/schedule";
import { DevToolsModule } from "@sunxjs/devtools";
import { defineMcpServer, McpModule } from "@sunxjs/mcp";
import { z } from "zod";

export interface UserRecord {
  readonly id: string;
  readonly name: string;
  readonly email: string;
}

@Injectable()
export class UsersStore {
  readonly #items = new Map<string, UserRecord>([
    ["u-1", { id: "u-1", name: "Ada", email: "ada@example.com" }],
  ]);
  readonly #byEmail = new Map<string, UserRecord>([
    ["ada@example.com", { id: "u-1", name: "Ada", email: "ada@example.com" }],
  ]);
  readonly #byIdempotencyKey = new Map<string, UserRecord>();
  #nextId = 2;

  list(): UserRecord[] {
    return [...this.#items.values()];
  }

  create(
    input: { name: string; email: string },
    idempotencyKey?: string,
  ): { readonly record: UserRecord; readonly created: boolean } {
    const trimmedKey = idempotencyKey?.trim();
    if (trimmedKey) {
      const replayed = this.#byIdempotencyKey.get(trimmedKey);
      if (replayed) return { record: replayed, created: false };
    }
    const emailKey = input.email.trim().toLowerCase();
    const existingByEmail = this.#byEmail.get(emailKey);
    if (existingByEmail) {
      if (trimmedKey) this.#byIdempotencyKey.set(trimmedKey, existingByEmail);
      return { record: existingByEmail, created: false };
    }
    const id = `u-${this.#nextId++}`;
    const record: UserRecord = { id, ...input };
    this.#items.set(id, record);
    this.#byEmail.set(emailKey, record);
    if (trimmedKey) this.#byIdempotencyKey.set(trimmedKey, record);
    return { record, created: true };
  }

  get(id: string): UserRecord | undefined {
    return this.#items.get(id);
  }
}

export const UsersController = defineController(
  { name: "UsersController", path: "/api/users", inject: [UsersStore] },
  (r, store) => {
    r.get("/", () => store.list());
    r.get("/:id", ({ params }) => {
      const user = store.get(params.id);
      return (
        user ??
        new Response(JSON.stringify({ error: "Not Found" }), {
          status: 404,
          headers: { "content-type": "application/json" },
        })
      );
    });
    r.post(
      "/",
      { body: z.object({ name: z.string().min(1), email: z.string().email() }) },
      (ctx) => {
        const key = ctx.headers.get("idempotency-key") ?? undefined;
        const { record, created } = store.create(ctx.valid.body, key);
        if (!created && !key) {
          return new Response(JSON.stringify({ error: "Email already exists", user: record }), {
            status: 409,
            headers: { "content-type": "application/json" },
          });
        }
        return new Response(JSON.stringify(record), {
          status: created ? 201 : 200,
          headers: {
            "content-type": "application/json",
            ...(created ? {} : { "idempotency-replayed": "true" }),
          },
        });
      },
    );
  },
);

export const HealthController = defineController({ name: "HealthController", path: "/" }, (r) => {
  r.get("/healthz", { static: true }, () => ({ ok: true, service: "saas-api" }));
});

export const UsersMcpServer = defineMcpServer(
  { name: "SaasUsersMcp", inject: [UsersStore] },
  (b, store) => {
    b.tool("list_users", { description: "List all workspace users" }, () => store.list());
    b.tool(
      "create_user",
      {
        description: "Create a workspace user",
        inputSchema: z.object({ name: z.string(), email: z.string().email() }),
      },
      (args: { name: string; email: string }) => store.create(args).record,
    );
  },
);

export const UsersModule = defineModule({
  name: "UsersModule",
  providers: [UsersStore, UsersController, HealthController, UsersMcpServer],
  exports: [UsersStore, UsersMcpServer],
});

export function createSaasAppModule(options: { devTools?: boolean } = {}) {
  const imports = [
    UsersModule,
    HttpModule.forRoot({
      logRoutes: false,
      banner: false,
      timeout: 15_000,
      pool: { maxPerRoute: 128, idleLowWater: 16, idleShrinkMs: 30_000 },
      middleware: [cors({ origin: "*" }), helmet(), rateLimit({ limit: 1000, window: 60_000 })],
      shutdown: { drainDelay: 100, timeout: 5_000 },
    }),
    OpenApiModule.forRoot({
      title: "Sunx SaaS API",
      version: "1.0.0",
      path: "/docs",
    }),
    ScheduleModule.forRoot({
      autoStart: false,
      lock: new MemoryScheduleLock({ ttlMs: 30_000 }),
    }),
    McpModule.forRoot({
      path: "/mcp",
      serverInfo: { name: "saas-api", version: "1.0.0" },
      modules: [UsersModule],
    }),
  ];
  if (options.devTools !== false) {
    imports.push(DevToolsModule.forRoot({ path: "/__sunx" }));
  }
  return defineModule({ name: "SaasApiRoot", imports });
}

export { Scheduler };
