// @sunxjs/transform-ignore
import { extractJsonSchema, type HttpSchema, type JsonSchema } from "@sunxjs/http";
import {
  getMcpPromptsMeta,
  getMcpResourcesMeta,
  getMcpToolsMeta,
  isMcpServerClass,
} from "./decorators.ts";
import { McpDefinitionError, McpError, McpErrorCode } from "./errors.ts";
import {
  FUNCTIONAL_MCP_DEF,
  isFunctionalMcpClass,
  type FunctionalMcpRecord,
} from "./functional.ts";
import type {
  McpCallContext,
  McpPromptResult,
  McpResourceContent,
  McpToolResult,
  RegisteredMcpPrompt,
  RegisteredMcpResource,
  RegisteredMcpTool,
} from "./types.ts";

function isStandardOrAdapter(value: unknown): value is HttpSchema {
  if (!value || (typeof value !== "object" && typeof value !== "function")) return false;
  const obj = value as Record<string, unknown>;
  return (
    obj["~sunx.schema"] === "adapter" ||
    (typeof obj["~standard"] === "object" &&
      obj["~standard"] !== null &&
      (obj["~standard"] as { version?: unknown }).version === 1)
  );
}

function toJsonSchema(schema: HttpSchema | JsonSchema | undefined): JsonSchema {
  if (!schema) return { type: "object", properties: {} };
  if (isStandardOrAdapter(schema)) {
    const extracted = extractJsonSchema(schema, "input");
    return extracted ?? { type: "object", properties: {} };
  }
  return schema as JsonSchema;
}

async function validateToolArgs(
  schema: HttpSchema | JsonSchema | undefined,
  rawArgs: unknown,
): Promise<unknown> {
  if (!schema || !isStandardOrAdapter(schema)) return rawArgs ?? {};
  const obj = schema as unknown as Record<string, unknown>;
  const input = rawArgs ?? {};
  if (obj["~sunx.schema"] === "adapter" && typeof obj.validate === "function") {
    const result = (await (obj.validate as (v: unknown, c: unknown) => unknown)(input, {
      source: "body",
    })) as { value?: unknown; issues?: readonly { message: string }[] };
    if (result.issues && result.issues.length > 0) {
      throw new McpError(
        McpErrorCode.InvalidParams,
        result.issues.map((i) => i.message).join("; "),
        result.issues,
      );
    }
    return result.value;
  }
  const std = obj["~standard"] as {
    validate: (v: unknown) => unknown | Promise<unknown>;
  };
  const result = (await std.validate(input)) as {
    value?: unknown;
    issues?: readonly { message: string }[];
  };
  if (result.issues && result.issues.length > 0) {
    throw new McpError(
      McpErrorCode.InvalidParams,
      result.issues.map((i) => i.message).join("; "),
      result.issues,
    );
  }
  return result.value;
}

export function normalizeToolResult(raw: unknown): McpToolResult {
  if (
    raw &&
    typeof raw === "object" &&
    "content" in raw &&
    Array.isArray((raw as { content: unknown }).content)
  ) {
    return raw as McpToolResult;
  }
  const text = typeof raw === "string" ? raw : JSON.stringify(raw ?? null);
  return {
    content: [{ type: "text", text }],
    ...(typeof raw === "object" && raw !== null ? { structuredContent: raw } : {}),
  };
}

export function normalizeResourceContents(
  uri: string,
  raw: unknown,
  mimeType?: string,
): readonly McpResourceContent[] {
  if (Array.isArray(raw)) return raw as readonly McpResourceContent[];
  if (raw && typeof raw === "object" && ("text" in raw || "blob" in raw)) {
    const rec = raw as McpResourceContent;
    return [
      {
        ...rec,
        uri: rec.uri ?? uri,
        ...((rec.mimeType ?? mimeType) ? { mimeType: rec.mimeType ?? mimeType } : {}),
      },
    ];
  }
  const isObj = typeof raw === "object" && raw !== null;
  return [
    {
      uri,
      mimeType: mimeType ?? (isObj ? "application/json" : "text/plain"),
      text: typeof raw === "string" ? raw : JSON.stringify(raw ?? ""),
    },
  ];
}

export function normalizePromptResult(raw: unknown, description?: string): McpPromptResult {
  if (
    raw &&
    typeof raw === "object" &&
    "messages" in raw &&
    Array.isArray((raw as { messages: unknown }).messages)
  ) {
    return raw as McpPromptResult;
  }
  const text = typeof raw === "string" ? raw : JSON.stringify(raw ?? "");
  return {
    ...(description ? { description } : {}),
    messages: [{ role: "user", content: { type: "text", text } }],
  };
}

function matchUriTemplate(template: string, uri: string): Record<string, string> | null {
  if (!template.includes("{")) {
    return template === uri ? {} : null;
  }
  const names: string[] = [];
  const escaped = template.replaceAll(/[.*+?^${}()|[\]\\]/g, "\\$&");
  const pattern = escaped.replaceAll(/\\\{([^}]+)\\\}/g, (_m, rawName: string) => {
    names.push(rawName);
    return "([^/]+)";
  });
  const regex = new RegExp(`^${pattern}$`);
  const match = regex.exec(uri);
  if (!match) return null;
  const params: Record<string, string> = {};
  for (let i = 0; i < names.length; i++) {
    params[names[i]!] = decodeURIComponent(match[i + 1] ?? "");
  }
  return params;
}

/** Central registry holding resolved MCP tools, resources, and prompts. */
export class McpRegistry {
  readonly #tools = new Map<string, RegisteredMcpTool>();
  readonly #resources: RegisteredMcpResource[] = [];
  readonly #prompts = new Map<string, RegisteredMcpPrompt>();

  registerInstance(instance: object): void {
    const functional = (instance as Record<symbol, unknown>)[FUNCTIONAL_MCP_DEF] as
      FunctionalMcpRecord | undefined;
    if (functional) {
      for (const tool of functional.tools) {
        this.registerTool({
          name: tool.name,
          description: tool.options.description,
          inputSchema: tool.options.inputSchema,
          jsonSchema: toJsonSchema(tool.options.inputSchema),
          invoke: (args, ctx) => tool.handler(args, ctx),
        });
      }
      for (const res of functional.resources) {
        this.registerResource({
          uri: res.uri,
          isTemplate: res.uri.includes("{"),
          name: res.options.name ?? res.uri,
          description: res.options.description,
          mimeType: res.options.mimeType,
          read: (params, uri, ctx) => res.handler(params, uri, ctx),
        });
      }
      for (const prompt of functional.prompts) {
        this.registerPrompt({
          name: prompt.name,
          description: prompt.options.description,
          arguments: prompt.options.arguments,
          get: (args, ctx) => prompt.handler(args, ctx),
        });
      }
      return;
    }

    const ctor = instance.constructor;
    if (!ctor) return;
    const obj = instance as Record<string, (...a: unknown[]) => unknown>;

    for (const entry of getMcpToolsMeta(ctor)) {
      const name = entry.name ?? entry.methodName;
      this.registerTool({
        name,
        description: entry.description,
        inputSchema: entry.inputSchema,
        jsonSchema: toJsonSchema(entry.inputSchema),
        invoke: (args, ctx) => obj[entry.methodName]!.call(instance, args, ctx),
      });
    }
    for (const entry of getMcpResourcesMeta(ctor)) {
      this.registerResource({
        uri: entry.uri,
        isTemplate: entry.uri.includes("{"),
        name: entry.name ?? entry.methodName,
        description: entry.description,
        mimeType: entry.mimeType,
        read: (params, uri, ctx) => obj[entry.methodName]!.call(instance, params, uri, ctx),
      });
    }
    for (const entry of getMcpPromptsMeta(ctor)) {
      const name = entry.name ?? entry.methodName;
      this.registerPrompt({
        name,
        description: entry.description,
        arguments: entry.arguments,
        get: (args, ctx) => obj[entry.methodName]!.call(instance, args, ctx),
      });
    }
  }

  registerTool(tool: RegisteredMcpTool): void {
    if (this.#tools.has(tool.name)) {
      throw new McpDefinitionError(`Duplicate MCP tool name "${tool.name}".`);
    }
    this.#tools.set(tool.name, tool);
  }

  registerResource(resource: RegisteredMcpResource): void {
    this.#resources.push(resource);
  }

  registerPrompt(prompt: RegisteredMcpPrompt): void {
    if (this.#prompts.has(prompt.name)) {
      throw new McpDefinitionError(`Duplicate MCP prompt name "${prompt.name}".`);
    }
    this.#prompts.set(prompt.name, prompt);
  }

  listTools() {
    return [...this.#tools.values()].map((t) => ({
      name: t.name,
      ...(t.description ? { description: t.description } : {}),
      inputSchema: t.jsonSchema,
    }));
  }

  async callTool(name: string, rawArgs: unknown, ctx: McpCallContext): Promise<McpToolResult> {
    const tool = this.#tools.get(name);
    if (!tool) {
      throw new McpError(McpErrorCode.MethodNotFound, `Unknown MCP tool "${name}".`);
    }
    const validated = await validateToolArgs(tool.inputSchema, rawArgs);
    try {
      const output = await tool.invoke(validated, ctx);
      return normalizeToolResult(output);
    } catch (err) {
      if (err instanceof McpError) throw err;
      return {
        isError: true,
        content: [{ type: "text", text: err instanceof Error ? err.message : String(err) }],
      };
    }
  }

  listResources() {
    return this.#resources
      .filter((r) => !r.isTemplate)
      .map((r) => ({
        uri: r.uri,
        name: r.name,
        ...(r.description ? { description: r.description } : {}),
        ...(r.mimeType ? { mimeType: r.mimeType } : {}),
      }));
  }

  listResourceTemplates() {
    return this.#resources
      .filter((r) => r.isTemplate)
      .map((r) => ({
        uriTemplate: r.uri,
        name: r.name,
        ...(r.description ? { description: r.description } : {}),
        ...(r.mimeType ? { mimeType: r.mimeType } : {}),
      }));
  }

  async readResource(
    uri: string,
    ctx: McpCallContext,
  ): Promise<{ contents: readonly McpResourceContent[] }> {
    for (const r of this.#resources) {
      const params = matchUriTemplate(r.uri, uri);
      if (params !== null) {
        const raw = await r.read(params, uri, ctx);
        return { contents: normalizeResourceContents(uri, raw, r.mimeType) };
      }
    }
    throw new McpError(McpErrorCode.InvalidParams, `MCP resource not found for URI "${uri}".`);
  }

  listPrompts() {
    return [...this.#prompts.values()].map((p) => ({
      name: p.name,
      ...(p.description ? { description: p.description } : {}),
      ...(p.arguments ? { arguments: p.arguments } : {}),
    }));
  }

  async getPrompt(
    name: string,
    args: Record<string, string>,
    ctx: McpCallContext,
  ): Promise<McpPromptResult> {
    const prompt = this.#prompts.get(name);
    if (!prompt) {
      throw new McpError(McpErrorCode.InvalidParams, `Unknown MCP prompt "${name}".`);
    }
    const raw = await prompt.get(args, ctx);
    return normalizePromptResult(raw, prompt.description);
  }
}

export function isAnyMcpServerClass(target: unknown): boolean {
  return isMcpServerClass(target) || isFunctionalMcpClass(target);
}
