# @sunxjs/mcp

First-class Model Context Protocol (MCP `2025-03-26`) server support for Sunx.

- Decorator API (`@McpServer`, `@McpTool`, `@McpResource`, `@McpPrompt`) and functional builder (`defineMcpServer`).
- Full `@sunxjs/core` constructor DI & per-invocation `ScopeContext` disposal.
- Reuses `@sunxjs/http` Standard Schema / TypeBox validation and `extractJsonSchema`.
- Streamable HTTP transport (`POST` single & batch JSON-RPC, `GET` SSE, `DELETE` session close) inheriting HTTP middleware (Auth, CORS, RateLimit).
- Bounded LRU session lifecycle (`maxSessions`, default `1_000`) with O(1) amortized lazy idle expiration (`sessionTtlMs`, default `30m`, `0` disables TTL), unified multi-SSE ownership per session (individual disconnect detaches only that stream; `DELETE`, eviction, expiration, and app shutdown close all remaining streams and release abort listeners & deduplication cache), and concurrent `tools/call` deduplication/replay per explicit session.
- Stdio transport (`runMcpStdio`) for local IDE/agent hosts.
- Zero-port `McpTestClient`.
