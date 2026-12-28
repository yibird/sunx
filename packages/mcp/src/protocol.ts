// @sunxjs/transform-ignore
import type { ScopeContext } from "@sunxjs/core";
import { McpError, McpErrorCode } from "./errors.ts";
import type { McpRegistry } from "./registry.ts";
import {
  MCP_PROTOCOL_VERSION,
  type JsonRpcRequest,
  type JsonRpcResponse,
  type McpServerInfo,
} from "./types.ts";

export interface McpProtocolHost {
  readonly serverInfo: McpServerInfo;
  readonly registry: McpRegistry;
  createScope(): ScopeContext;
}

function makeError(
  id: string | number | null,
  code: number,
  message: string,
  data?: unknown,
): JsonRpcResponse {
  return {
    jsonrpc: "2.0",
    id,
    error: { code, message, ...(data === undefined ? {} : { data }) },
  };
}

/** Handles one JSON-RPC 2.0 MCP message, returning `null` for notifications. */
export async function handleMcpMessage(
  host: McpProtocolHost,
  payload: unknown,
  options: { signal?: AbortSignal; sessionId?: string; headers?: Headers } = {},
): Promise<JsonRpcResponse | null> {
  if (!payload || typeof payload !== "object" || Array.isArray(payload)) {
    return makeError(null, McpErrorCode.InvalidRequest, "Invalid JSON-RPC request object.");
  }
  const req = payload as Partial<JsonRpcRequest>;
  const isNotification = !("id" in req) || req.id === undefined;
  const id = req.id ?? null;
  if (req.jsonrpc !== "2.0" || typeof req.method !== "string") {
    return makeError(id, McpErrorCode.InvalidRequest, "Expected jsonrpc='2.0' and string method.");
  }

  if (isNotification && req.method.startsWith("notifications/")) {
    return null;
  }

  const scope = host.createScope();
  const signal = options.signal ?? new AbortController().signal;
  const ctx = {
    signal,
    scope,
    ...(options.sessionId ? { sessionId: options.sessionId } : {}),
    ...(options.headers ? { headers: options.headers } : {}),
  };

  try {
    let result: unknown;
    switch (req.method) {
      case "initialize":
        result = {
          protocolVersion: MCP_PROTOCOL_VERSION,
          capabilities: {
            tools: { listChanged: false },
            resources: { subscribe: false, listChanged: false },
            prompts: { listChanged: false },
          },
          serverInfo: host.serverInfo,
        };
        break;
      case "ping":
        result = {};
        break;
      case "tools/list":
        result = { tools: host.registry.listTools() };
        break;
      case "tools/call": {
        const name = req.params?.name;
        if (typeof name !== "string" || !name) {
          throw new McpError(McpErrorCode.InvalidParams, "tools/call requires string params.name.");
        }
        result = await host.registry.callTool(name, req.params?.arguments ?? {}, ctx);
        break;
      }
      case "resources/list":
        result = { resources: host.registry.listResources() };
        break;
      case "resources/templates/list":
        result = { resourceTemplates: host.registry.listResourceTemplates() };
        break;
      case "resources/read": {
        const uri = req.params?.uri;
        if (typeof uri !== "string" || !uri) {
          throw new McpError(
            McpErrorCode.InvalidParams,
            "resources/read requires string params.uri.",
          );
        }
        result = await host.registry.readResource(uri, ctx);
        break;
      }
      case "prompts/list":
        result = { prompts: host.registry.listPrompts() };
        break;
      case "prompts/get": {
        const name = req.params?.name;
        if (typeof name !== "string" || !name) {
          throw new McpError(
            McpErrorCode.InvalidParams,
            "prompts/get requires string params.name.",
          );
        }
        const args = (req.params?.arguments ?? {}) as Record<string, string>;
        result = await host.registry.getPrompt(name, args, ctx);
        break;
      }
      default:
        throw new McpError(McpErrorCode.MethodNotFound, `Method "${req.method}" not found.`);
    }

    if (isNotification) return null;
    return { jsonrpc: "2.0", id, result };
  } catch (err) {
    if (isNotification) return null;
    if (err instanceof McpError) {
      return makeError(id, err.code, err.message, err.data);
    }
    return makeError(
      id,
      McpErrorCode.InternalError,
      err instanceof Error ? err.message : "Internal MCP error.",
    );
  } finally {
    await scope.dispose();
  }
}

/** Handles a single JSON-RPC message or a batch array. */
export async function handleMcpPayload(
  host: McpProtocolHost,
  payload: unknown,
  options: { signal?: AbortSignal; sessionId?: string; headers?: Headers } = {},
): Promise<JsonRpcResponse | JsonRpcResponse[] | null> {
  if (Array.isArray(payload)) {
    if (payload.length === 0) {
      return makeError(null, McpErrorCode.InvalidRequest, "Empty JSON-RPC batch.");
    }
    const responses: JsonRpcResponse[] = [];
    for (const item of payload) {
      const res = await handleMcpMessage(host, item, options);
      if (res !== null) responses.push(res);
    }
    return responses.length > 0 ? responses : null;
  }
  return handleMcpMessage(host, payload, options);
}
