import { expect, test } from "bun:test";
import * as http from "../index.ts";

const RUNTIME_EXPORTS = [
  "BadRequestError",
  "ConflictError",
  "CookieJar",
  "Controller",
  "Delete",
  "ErrorFilter",
  "ForbiddenError",
  "Gateway",
  "Get",
  "Head",
  "HttpDefinitionError",
  "HttpError",
  "HttpFactory",
  "HttpModule",
  "HttpServer",
  "HttpSession",
  "HttpShutdownTimeoutError",
  "HttpStatus",
  "HttpStatusText",
  "HttpValidationError",
  "InternalServerError",
  "MemorySessionStore",
  "NotFoundError",
  "OnClose",
  "OnMessage",
  "OnOpen",
  "OnPing",
  "OnPong",
  "OnUpgrade",
  "Options",
  "Patch",
  "Post",
  "Put",
  "ServiceUnavailableError",
  "SetMetadata",
  "Sse",
  "SseStream",
  "TooManyRequestsError",
  "UnauthorizedError",
  "UnprocessableEntityError",
  "Middleware",
  "WebSocket",
  "bodyLimit",
  "controllersFromModules",
  "cors",
  "createMetadataKey",
  "createSchemaAdapter",
  "createStateKey",
  "csrf",
  "defaultStatusFor",
  "defineController",
  "defineRouteSchemas",
  "etag",
  "extractJsonSchema",
  "getSession",
  "healthCheck",
  "html",
  "json",
  "noContent",
  "rateLimit",
  "redirect",
  "registerJsonSchemaConverter",
  "securityHeaders",
  "session",
  "text",
].sort();

test("the runtime public API is a reviewed, fixed surface", () => {
  expect(Object.keys(http).sort()).toEqual(RUNTIME_EXPORTS);
  expect((http as Record<string, unknown>).default).toBeUndefined();
});

test("@Gateway stays available as a deprecated alias of @WebSocket", () => {
  expect(http.Gateway).toBe(http.WebSocket);
});

test("internal router, server and context classes stay private", () => {
  const internals = [
    "RequestContext",
    "RequestTracker",
    "composeMiddleware",
    "describeController",
    "discoverController",
    "discoverGateway",
    "markController",
    "serve",
  ];
  for (const name of internals) expect(name in http).toBe(false);
});

test("metadata keys are isolated symbols and describe their purpose", () => {
  const first = http.createMetadataKey("sunx.test:one");
  const second = http.createMetadataKey("sunx.test:one");
  expect(first).not.toBe(second);
  expect(first.description).toBe("sunx.test:one");
  expect(http.createMetadataKey().description).toBe("sunx.http.metadata");
});
