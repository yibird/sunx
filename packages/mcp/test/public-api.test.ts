import { expect, test } from "bun:test";
import * as mcp from "../index.ts";

const RUNTIME_EXPORTS = [
  "MCP_HOST",
  "MCP_PROTOCOL_VERSION",
  "MCP_REGISTRY",
  "McpDefinitionError",
  "McpError",
  "McpErrorCode",
  "McpModule",
  "McpPrompt",
  "McpRegistry",
  "McpResource",
  "McpServer",
  "McpSessionTracker",
  "McpTestClient",
  "McpTool",
  "createMcpHttpHandlers",
  "createStdioMcpTransport",
  "defineMcpServer",
  "handleMcpMessage",
  "handleMcpPayload",
  "runMcpStdio",
].sort();

test("@sunxjs/mcp runtime public API is fixed with no default export", () => {
  expect(Object.keys(mcp).sort()).toEqual(RUNTIME_EXPORTS);
  expect((mcp as Record<string, unknown>).default).toBeUndefined();
});

test("McpError codes and classes match JSON-RPC 2.0 specification", () => {
  expect(mcp.McpErrorCode).toEqual({
    ParseError: -32700,
    InvalidRequest: -32600,
    MethodNotFound: -32601,
    InvalidParams: -32602,
    InternalError: -32603,
  });
  const err = new mcp.McpError(mcp.McpErrorCode.InvalidParams, "bad", { field: "a" });
  expect(err).toBeInstanceOf(Error);
  expect(err.name).toBe("McpError");
  expect(err.code).toBe(-32602);
  expect(err.data).toEqual({ field: "a" });
});
