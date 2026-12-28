// @sunxjs/transform-ignore
import type { ScopeContext } from "@sunxjs/core";
import type { HttpSchema, JsonSchema } from "@sunxjs/http";

export const MCP_PROTOCOL_VERSION = "2025-03-26";

export interface McpServerInfo {
  readonly name: string;
  readonly version: string;
}

export interface JsonRpcRequest {
  readonly jsonrpc: "2.0";
  readonly id?: string | number | null;
  readonly method: string;
  readonly params?: Record<string, unknown>;
}

export interface JsonRpcResponse {
  readonly jsonrpc: "2.0";
  readonly id: string | number | null;
  readonly result?: unknown;
  readonly error?: {
    readonly code: number;
    readonly message: string;
    readonly data?: unknown;
  };
}

export interface McpCallContext {
  readonly signal: AbortSignal;
  readonly scope: ScopeContext;
  readonly sessionId?: string;
  readonly headers?: Headers;
}

export interface McpToolOptions {
  readonly name?: string;
  readonly description?: string;
  readonly inputSchema?: HttpSchema | JsonSchema;
}

export interface McpResourceOptions {
  readonly uri: string;
  readonly name?: string;
  readonly description?: string;
  readonly mimeType?: string;
}

export interface McpPromptArgument {
  readonly name: string;
  readonly description?: string;
  readonly required?: boolean;
}

export interface McpPromptOptions {
  readonly name?: string;
  readonly description?: string;
  readonly arguments?: readonly McpPromptArgument[];
}

export interface McpServerOptions {
  readonly name?: string;
  readonly description?: string;
}

export interface McpContentBlock {
  readonly type: "text";
  readonly text: string;
}

export interface McpToolResult {
  readonly content: readonly McpContentBlock[];
  readonly isError?: boolean;
  readonly structuredContent?: unknown;
}

export interface McpResourceContent {
  readonly uri: string;
  readonly mimeType?: string;
  readonly text?: string;
  readonly blob?: string;
}

export interface McpPromptMessage {
  readonly role: "user" | "assistant";
  readonly content: McpContentBlock;
}

export interface McpPromptResult {
  readonly description?: string;
  readonly messages: readonly McpPromptMessage[];
}

export interface RegisteredMcpTool {
  readonly name: string;
  readonly description?: string;
  readonly inputSchema?: HttpSchema | JsonSchema;
  readonly jsonSchema: JsonSchema;
  readonly invoke: (args: unknown, ctx: McpCallContext) => unknown | Promise<unknown>;
}

export interface RegisteredMcpResource {
  readonly uri: string;
  readonly isTemplate: boolean;
  readonly name: string;
  readonly description?: string;
  readonly mimeType?: string;
  readonly read: (
    params: Record<string, string>,
    uri: string,
    ctx: McpCallContext,
  ) => unknown | Promise<unknown>;
}

export interface RegisteredMcpPrompt {
  readonly name: string;
  readonly description?: string;
  readonly arguments?: readonly McpPromptArgument[];
  readonly get: (args: Record<string, string>, ctx: McpCallContext) => unknown | Promise<unknown>;
}
