// @sunxjs/transform-ignore
import {
  createToken,
  defineModule,
  findClassProviderModules,
  MODULES,
  type DynamicModule,
  type InjectionToken,
  type ModuleInput,
  type ModuleRegistry,
  type ProviderLike,
  type ScopeContext,
} from "@sunxjs/core";
import { defineController, type MetadataKey, type MiddlewareInput } from "@sunxjs/http";
import { createMcpHttpHandlers } from "./http-transport.ts";
import type { McpProtocolHost } from "./protocol.ts";
import { isAnyMcpServerClass, McpRegistry } from "./registry.ts";
import type { McpServerInfo } from "./types.ts";

export interface McpModuleOptions {
  /** HTTP mount path for Streamable HTTP transport. Default: `"/mcp"`. */
  readonly path?: string;
  /** Server identity returned during MCP `initialize`. */
  readonly serverInfo: McpServerInfo;
  /** Middleware applied to the MCP HTTP endpoint (e.g. Auth, RateLimit, CORS). */
  readonly middleware?: readonly MiddlewareInput[];
  /** Explicit MCP server classes/tokens to register. */
  readonly servers?: readonly InjectionToken<object>[];
  /** Modules to scan for `@McpServer` / `defineMcpServer` providers. */
  readonly modules?: readonly ModuleInput[];
  /** Additional modules imported alongside MCP. */
  readonly imports?: readonly ModuleInput[];
  /** Expose MCP controller on HTTP. Default: `true`. */
  readonly http?: boolean;
  /** Register as global module. Default: `false`. */
  readonly global?: boolean;
}

export const MCP_REGISTRY = createToken<McpRegistry>("sunx:mcp:registry");
export const MCP_HOST = createToken<McpProtocolHost>("sunx:mcp:host");

const MCP_BASE = defineModule({ name: "McpModule" });
const OPENAPI_EXCLUDE_META_KEY = Symbol.for("sunx:openapi:exclude") as MetadataKey<boolean>;

export class McpModule {
  /** Registers an MCP server runtime with optional Streamable HTTP endpoint mounted on `@sunxjs/http`. */
  static forRoot(options: McpModuleOptions): DynamicModule {
    const mountPath = options.path ?? "/mcp";
    const registry = new McpRegistry();

    const mod: DynamicModule = {
      module: MCP_BASE,
      global: options.global ?? false,
      imports: [...(options.imports ?? [])],
      providers: [],
      exports: [MCP_REGISTRY, MCP_HOST],
    };

    const hostProvider = {
      provide: MCP_HOST,
      inject: [MODULES],
      useFactory: (modules: ModuleRegistry): McpProtocolHost => {
        const ownerRef = modules.module(mod);
        // Resolve explicit servers or auto-discovered servers across target modules.
        if (options.servers && options.servers.length > 0) {
          for (const token of options.servers) {
            const declaring = findClassProviderModules(modules, token);
            const ref = declaring[0] ? modules.module(declaring[0]) : ownerRef;
            registry.registerInstance(ref.get(token));
          }
        } else {
          const allowed =
            options.modules && options.modules.length > 0 ? new Set(options.modules) : undefined;
          const seen = new Set<InjectionToken>();
          for (const desc of modules.classProviders()) {
            if (allowed && !allowed.has(desc.module)) continue;
            if (!isAnyMcpServerClass(desc.ctor) || seen.has(desc.token)) continue;
            seen.add(desc.token);
            registry.registerInstance(modules.module(desc.module).get(desc.token) as object);
          }
        }

        return {
          serverInfo: options.serverInfo,
          registry,
          createScope: (): ScopeContext => ownerRef.createScope("custom"),
        };
      },
    };

    const providers: ProviderLike[] = [{ provide: MCP_REGISTRY, useValue: registry }, hostProvider];

    if (options.http !== false) {
      const McpHttpController = defineController(
        {
          name: "McpHttpController",
          path: mountPath,
          inject: [MCP_HOST],
          metadata: [[OPENAPI_EXCLUDE_META_KEY, true]],
          ...(options.middleware ? { middleware: options.middleware } : {}),
        },
        (r, host) => {
          const handlers = createMcpHttpHandlers(host);
          r.post("/", (ctx) => handlers.post(ctx));
          r.get("/", (ctx) => handlers.get(ctx));
          r.delete("/", (ctx) => handlers.del(ctx));
        },
      );
      providers.push(McpHttpController);
    }

    (mod.providers as ProviderLike[]).push(...providers);
    return mod;
  }
}
