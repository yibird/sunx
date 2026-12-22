import { describe, expect, it } from "bun:test";
import * as rootApi from "../index.ts";
import * as httpApi from "../src/http/index.ts";
import * as queueApi from "../src/queue/index.ts";
import * as testingApi from "../src/testing/contracts.ts";

describe("@sunxjs/logger public API contract", () => {
  it("exports exact expected runtime symbols from root entry without default export", () => {
    expect("default" in rootApi).toBe(false);
    expect(Object.keys(rootApi).sort()).toEqual(
      [
        "ConsoleTransport",
        "DEFAULT_MASK_FIELDS",
        "FileTransport",
        "LOG_LEVEL_WEIGHTS",
        "LoggerClosedError",
        "LoggerConfigurationError",
        "LoggerError",
        "LoggerModule",
        "LoggerTransportError",
        "MemoryTransport",
        "RESERVED_LOG_FIELDS",
        "STRUCTURED_LOGGER",
        "StreamTransport",
        "assertLogLevel",
        "buildFlatRecord",
        "createSanitizer",
        "createStructuredLogger",
        "createTraceContext",
        "createTraceparentHeader",
        "emailTraceHook",
        "formatTraceparent",
        "generateSpanId",
        "generateTraceId",
        "getLogContext",
        "isLevelEnabled",
        "isStructuredLogger",
        "isValidSpanId",
        "isValidTraceId",
        "jsonFormat",
        "parseByteSize",
        "parseTraceparent",
        "prettyFormat",
        "runWithLogContext",
        "safeJsonStringify",
        "scheduleTraceWrapper",
        "serializeError",
        "serializeRequest",
        "serializeResponse",
        "updateLogContext",
      ].sort(),
    );
  });

  it("exports exact expected runtime symbols from subpath entries", () => {
    expect("default" in httpApi).toBe(false);
    expect(Object.keys(httpApi).sort()).toEqual(
      [
        "createTraceparentHeader",
        "formatTraceparent",
        "getLogContext",
        "getRequestLogger",
        "getRequestTrace",
        "httpLogging",
        "parseTraceparent",
        "runWithLogContext",
        "updateLogContext",
      ].sort(),
    );

    expect("default" in queueApi).toBe(false);
    expect(Object.keys(queueApi).sort()).toEqual(
      [
        "createTraceparentHeader",
        "getLogContext",
        "injectQueueTraceHeaders",
        "queueLoggingObserver",
        "queueTraceInterceptor",
        "runJobWithLogContext",
        "runWithLogContext",
        "updateLogContext",
        "withJobLogContext",
      ].sort(),
    );

    expect("default" in testingApi).toBe(false);
    expect(Object.keys(testingApi).sort()).toEqual(
      ["createTestLogger", "verifyLogTransportContract"].sort(),
    );
  });

  it("fixes typed error hierarchy and reserved flat JSON fields", () => {
    expect(rootApi.RESERVED_LOG_FIELDS).toEqual([
      "timestamp",
      "level",
      "message",
      "event",
      "package",
      "traceId",
      "spanId",
      "requestId",
      "error",
    ]);

    const closed = new rootApi.LoggerClosedError("already closed");
    expect(closed.name).toBe("LoggerClosedError");
    expect(closed).toBeInstanceOf(rootApi.LoggerError);

    expect(typeof rootApi.LoggerModule).toBe("function");
    expect(typeof rootApi.LoggerModule.forRoot).toBe("function");
    expect(typeof rootApi.LoggerModule.forRootAsync).toBe("function");
  });
});
