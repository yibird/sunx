// @sunxjs/transform-ignore
import { handleMcpPayload, type McpProtocolHost } from "./protocol.ts";
import type { JsonRpcResponse } from "./types.ts";

/** Zero-port test client for invoking MCP tools, resources, and prompts directly. */
export class McpTestClient {
  #nextId = 1;
  constructor(private readonly host: McpProtocolHost) {}

  async request(method: string, params?: Record<string, unknown>): Promise<JsonRpcResponse> {
    const res = await handleMcpPayload(this.host, {
      jsonrpc: "2.0",
      id: this.#nextId++,
      method,
      ...(params ? { params } : {}),
    });
    return res as JsonRpcResponse;
  }

  initialize() {
    return this.request("initialize");
  }
  listTools() {
    return this.request("tools/list");
  }
  callTool(name: string, args?: Record<string, unknown>) {
    return this.request("tools/call", { name, arguments: args ?? {} });
  }
  listResources() {
    return this.request("resources/list");
  }
  listResourceTemplates() {
    return this.request("resources/templates/list");
  }
  readResource(uri: string) {
    return this.request("resources/read", { uri });
  }
  listPrompts() {
    return this.request("prompts/list");
  }
  getPrompt(name: string, args?: Record<string, string>) {
    return this.request("prompts/get", { name, arguments: args ?? {} });
  }
}
