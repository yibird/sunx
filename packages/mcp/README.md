# @sunxjs/mcp

First-class Model Context Protocol (MCP `2025-03-26`) server support for Sunx.

- Decorator API (`@McpServer`, `@McpTool`, `@McpResource`, `@McpPrompt`) and functional builder (`defineMcpServer`).
- Full `@sunxjs/core` constructor DI & per-invocation `ScopeContext` disposal.
- Reuses `@sunxjs/http` Standard Schema / TypeBox validation and `extractJsonSchema`.
- Streamable HTTP transport (`POST` single & batch JSON-RPC, `GET` SSE, `DELETE` session close) inheriting HTTP middleware (Auth, CORS, RateLimit).
- Stdio transport (`runMcpStdio`) for local IDE/agent hosts.
- Zero-port `McpTestClient`.
