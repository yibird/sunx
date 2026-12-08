import { describe, expect, it } from "bun:test";
import * as rootApi from "../index.ts";
import * as httpApi from "../src/http.ts";
import * as queueApi from "../src/queue.ts";
import * as testingApi from "../src/testing/contracts.ts";

describe("@sunx/logger public API contract", () => {
  it("exports exact expected runtime symbols from root entry without default export", () => {
    expect("default" in rootApi).toBe(false);
    expect(Object.keys(rootApi).sort()).toEqual(
      [
        "ConsoleTransport",
        "DEFAULT_MASK_FIELDS",
        "FileTransport",
        "LOGGER_ERROR_CODES",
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

  it("fixes SXL1000-SXL1999 error codes and reserved flat JSON fields", () => {
    expect(rootApi.LOGGER_ERROR_CODES).toEqual({
      Configuration: "SXL1000",
      Transport: "SXL1001",
      Closed: "SXL1002",
    });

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
    expect(closed.code).toBe("SXL1002");
    expect(closed.name).toBe("LoggerClosedError");
    expect(closed).toBeInstanceOf(rootApi.LoggerError);

    expect(typeof rootApi.LoggerModule).toBe("function");
    expect(typeof rootApi.LoggerModule.forRoot).toBe("function");
    expect(typeof rootApi.LoggerModule.forRootAsync).toBe("function");
  });
});
