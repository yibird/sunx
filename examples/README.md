# Sunx Official Reference Projects

Three end-to-end reference applications demonstrating production Sunx patterns:

| Example | Highlights | Run Tests |
|---|---|---|
| [`saas-api`](./saas-api) | `HttpModule` (`static: true` `/healthz`, `pool`, `session`), CORS, Helmet, RateLimit, OpenAPI, Schedule (`MemoryScheduleLock`), Queue, DevTools, MCP, Dockerfile | `bun test --preload ./examples/resolve.preload.ts ./examples/saas-api/test` |
| [`realtime-collab`](./realtime-collab) | `@WebSocket` + `MemoryWebSocketPubSub`, `@Sse` live feed, `CookieJar`/`HttpSession`, rate limiting | `bun test --preload ./examples/resolve.preload.ts ./examples/realtime-collab/test` |
| [`monorepo-fullstack`](./monorepo-fullstack) | Shared `defineHttpContract` + `createHttpClient` typed API + `@sunxjs/testing` zero-port tests | `bun test --preload ./examples/resolve.preload.ts ./examples/monorepo-fullstack/test` |
