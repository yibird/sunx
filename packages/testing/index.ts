// Module builder & app harness
export {
  Test,
  TestingModuleBuilder,
  createTestApp,
  createTestingModule,
} from "./src/module-builder.ts";
export type { OverrideModuleBuilder, OverrideProviderBuilder } from "./src/module-builder.ts";
export type {
  TestingApp,
  TestingCompileOptions,
  TestingModuleMetadata,
} from "./src/module-options.ts";

// HTTP client & ephemeral server
export { TestRequest } from "./src/http-client/request.ts";
export { createTestAgent, request } from "./src/http-client/index.ts";
export type { ParsedSetCookie } from "./src/http-client/cookies.ts";
export type { RequestTarget } from "./src/http-client/request.ts";
export type { TestAgent, TestClient } from "./src/http-client/index.ts";
export type { TestResponse } from "./src/http-client/response.ts";
export { createTestServer } from "./src/server.ts";
export type { TestServer } from "./src/server.ts";

// Event recorder
export { createEventRecorder } from "./src/events.ts";
export type { EventRecorder, RecordedEvent } from "./src/events.ts";

// Virtual clock
export { TEST_CLOCK, createTestClock } from "./src/clock.ts";
export type { TestClock, TestTimerHandle } from "./src/clock.ts";

// Spies & auto-mocking
export { createAutoMock, createAutoMocker, createSpy } from "./src/mocker.ts";
export type { MockCall, SpyFn } from "./src/mocker.ts";

// Errors
export { TestingAssertionError, TestingConfigurationError, TestingError } from "./src/errors.ts";
