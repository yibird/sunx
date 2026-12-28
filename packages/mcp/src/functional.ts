// @sunxjs/transform-ignore
import type { ProviderDependency, ResolvedDependencies } from "@sunxjs/core";
import { McpDefinitionError } from "./errors.ts";
import type {
  McpCallContext,
  McpPromptOptions,
  McpResourceOptions,
  McpToolOptions,
} from "./types.ts";

export interface FunctionalMcpToolDef {
  readonly name: string;
  readonly options: McpToolOptions;
  readonly handler: (args: any, ctx: McpCallContext) => unknown | Promise<unknown>;
}

export interface FunctionalMcpResourceDef {
  readonly uri: string;
  readonly options: McpResourceOptions;
  readonly handler: (
    params: Record<string, string>,
    uri: string,
    ctx: McpCallContext,
  ) => unknown | Promise<unknown>;
}

export interface FunctionalMcpPromptDef {
  readonly name: string;
  readonly options: McpPromptOptions;
  readonly handler: (
    args: Record<string, string>,
    ctx: McpCallContext,
  ) => unknown | Promise<unknown>;
}

export interface McpServerBuilder {
  tool(
    name: string,
    options: McpToolOptions,
    handler: (args: any, ctx: McpCallContext) => unknown | Promise<unknown>,
  ): McpServerBuilder;
  resource(
    uri: string,
    options: Omit<McpResourceOptions, "uri">,
    handler: (
      params: Record<string, string>,
      uri: string,
      ctx: McpCallContext,
    ) => unknown | Promise<unknown>,
  ): McpServerBuilder;
  prompt(
    name: string,
    options: McpPromptOptions,
    handler: (args: Record<string, string>, ctx: McpCallContext) => unknown | Promise<unknown>,
  ): McpServerBuilder;
}

export interface DefineMcpServerOptions<D extends readonly ProviderDependency[] = readonly []> {
  readonly name?: string;
  readonly description?: string;
  readonly inject?: D;
}

export const FUNCTIONAL_MCP_DEF = Symbol.for("sunx:mcp:functional");

export interface FunctionalMcpRecord {
  readonly name: string;
  readonly description?: string;
  readonly tools: readonly FunctionalMcpToolDef[];
  readonly resources: readonly FunctionalMcpResourceDef[];
  readonly prompts: readonly FunctionalMcpPromptDef[];
}

export type DefinedMcpServer = new (...args: never[]) => object;

/** Functional builder defining an injectable MCP server with optional DI dependencies. */
export function defineMcpServer<const D extends readonly ProviderDependency[] = readonly []>(
  options: DefineMcpServerOptions<D>,
  setup: (b: McpServerBuilder, ...deps: ResolvedDependencies<D>) => void,
): DefinedMcpServer {
  if (typeof setup !== "function") {
    throw new McpDefinitionError("defineMcpServer() requires a setup callback.");
  }
  const serverName = options.name ?? "FunctionalMcpServer";

  const ServerClass = class {
    readonly [FUNCTIONAL_MCP_DEF]: FunctionalMcpRecord;
    constructor(...deps: unknown[]) {
      const tools: FunctionalMcpToolDef[] = [];
      const resources: FunctionalMcpResourceDef[] = [];
      const prompts: FunctionalMcpPromptDef[] = [];
      const builder: McpServerBuilder = {
        tool(name, opts, handler) {
          tools.push({ name, options: { ...opts, name }, handler });
          return builder;
        },
        resource(uri, opts, handler) {
          resources.push({ uri, options: { ...opts, uri, name: opts.name ?? uri }, handler });
          return builder;
        },
        prompt(name, opts, handler) {
          prompts.push({ name, options: { ...opts, name }, handler });
          return builder;
        },
      };
      setup(builder, ...(deps as ResolvedDependencies<D>));
      this[FUNCTIONAL_MCP_DEF] = {
        name: serverName,
        description: options.description,
        tools,
        resources,
        prompts,
      };
    }
  };

  Object.defineProperty(ServerClass, "name", { value: serverName });
  (ServerClass as unknown as { inject: readonly ProviderDependency[] }).inject =
    options.inject ?? [];
  (ServerClass as unknown as Record<symbol, unknown>)[FUNCTIONAL_MCP_DEF] = true;
  return ServerClass as unknown as DefinedMcpServer;
}

export function isFunctionalMcpClass(target: unknown): boolean {
  return (
    typeof target === "function" &&
    Boolean((target as unknown as Record<symbol, unknown>)[FUNCTIONAL_MCP_DEF])
  );
}
