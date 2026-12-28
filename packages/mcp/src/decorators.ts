// @sunxjs/transform-ignore
import { McpDefinitionError } from "./errors.ts";
import type {
  McpPromptOptions,
  McpResourceOptions,
  McpServerOptions,
  McpToolOptions,
} from "./types.ts";

const MCP_SERVER_META = Symbol.for("sunx:mcp:server");
const MCP_TOOLS_META = Symbol.for("sunx:mcp:tools");
const MCP_RESOURCES_META = Symbol.for("sunx:mcp:resources");
const MCP_PROMPTS_META = Symbol.for("sunx:mcp:prompts");

export interface ToolMetadataEntry extends McpToolOptions {
  readonly methodName: string;
}
export interface ResourceMetadataEntry extends McpResourceOptions {
  readonly methodName: string;
}
export interface PromptMetadataEntry extends McpPromptOptions {
  readonly methodName: string;
}

const serverMetaMap = new WeakMap<object, McpServerOptions>();
const toolsMetaMap = new WeakMap<object, ToolMetadataEntry[]>();
const resourcesMetaMap = new WeakMap<object, ResourceMetadataEntry[]>();
const promptsMetaMap = new WeakMap<object, PromptMetadataEntry[]>();

function pushEntry<T>(map: WeakMap<object, T[]>, ctor: object, entry: T): void {
  let list = map.get(ctor);
  if (!list) {
    list = [];
    map.set(ctor, list);
  }
  list.push(entry);
}

/** Class decorator marking an injectable provider as an MCP server exposing tools, resources, and prompts. */
export function McpServer(options: McpServerOptions = {}) {
  return function (
    target: abstract new (...args: never[]) => object,
    context: ClassDecoratorContext,
  ) {
    serverMetaMap.set(target, {
      name: options.name ?? String(context.name ?? "McpServer"),
      description: options.description,
    });
    (target as unknown as Record<symbol, unknown>)[MCP_SERVER_META] = true;
    context.addInitializer(function () {
      const ctor = (this as { constructor?: object })?.constructor;
      if (ctor && !serverMetaMap.has(ctor)) {
        serverMetaMap.set(ctor, options);
      }
    });
  };
}

/** Method decorator registering an MCP tool on an `@McpServer` class. */
export function McpTool(options: McpToolOptions = {}) {
  return function (target: (...args: any[]) => unknown, context: ClassMethodDecoratorContext) {
    if (typeof context.name === "symbol") {
      throw new McpDefinitionError("@McpTool cannot decorate a symbol method name.");
    }
    const methodName = String(context.name);
    context.addInitializer(function () {
      const ctor = (this as object).constructor;
      const list = toolsMetaMap.get(ctor) ?? [];
      if (!list.some((e) => e.methodName === methodName)) {
        pushEntry(toolsMetaMap, ctor, {
          ...options,
          name: options.name ?? methodName,
          methodName,
        });
      }
    });
    void target;
  };
}

/** Method decorator registering an MCP resource or URI template resource on an `@McpServer` class. */
export function McpResource(options: McpResourceOptions) {
  if (!options || !options.uri) {
    throw new McpDefinitionError("@McpResource requires a non-empty uri.");
  }
  return function (target: (...args: any[]) => unknown, context: ClassMethodDecoratorContext) {
    if (typeof context.name === "symbol") {
      throw new McpDefinitionError("@McpResource cannot decorate a symbol method name.");
    }
    const methodName = String(context.name);
    context.addInitializer(function () {
      const ctor = (this as object).constructor;
      const list = resourcesMetaMap.get(ctor) ?? [];
      if (!list.some((e) => e.methodName === methodName)) {
        pushEntry(resourcesMetaMap, ctor, {
          ...options,
          name: options.name ?? methodName,
          methodName,
        });
      }
    });
    void target;
  };
}

/** Method decorator registering an MCP prompt on an `@McpServer` class. */
export function McpPrompt(options: McpPromptOptions = {}) {
  return function (target: (...args: any[]) => unknown, context: ClassMethodDecoratorContext) {
    if (typeof context.name === "symbol") {
      throw new McpDefinitionError("@McpPrompt cannot decorate a symbol method name.");
    }
    const methodName = String(context.name);
    context.addInitializer(function () {
      const ctor = (this as object).constructor;
      const list = promptsMetaMap.get(ctor) ?? [];
      if (!list.some((e) => e.methodName === methodName)) {
        pushEntry(promptsMetaMap, ctor, {
          ...options,
          name: options.name ?? methodName,
          methodName,
        });
      }
    });
    void target;
  };
}

export function isMcpServerClass(target: unknown): target is new (...args: never[]) => object {
  return (
    typeof target === "function" &&
    (serverMetaMap.has(target) ||
      Boolean((target as unknown as Record<symbol, unknown>)[MCP_SERVER_META]))
  );
}

export function getMcpServerMeta(ctor: object): McpServerOptions | undefined {
  return serverMetaMap.get(ctor);
}

export function getMcpToolsMeta(ctor: object): readonly ToolMetadataEntry[] {
  return toolsMetaMap.get(ctor) ?? [];
}

export function getMcpResourcesMeta(ctor: object): readonly ResourceMetadataEntry[] {
  return resourcesMetaMap.get(ctor) ?? [];
}

export function getMcpPromptsMeta(ctor: object): readonly PromptMetadataEntry[] {
  return promptsMetaMap.get(ctor) ?? [];
}

export { MCP_PROMPTS_META, MCP_RESOURCES_META, MCP_SERVER_META, MCP_TOOLS_META };
