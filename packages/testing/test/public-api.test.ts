import { describe, expect, test } from "bun:test";
import * as testingPkg from "../index.ts";

describe("@sunxjs/testing public API", () => {
  test("exports the fixed public surface", () => {
    expect(Object.keys(testingPkg).sort()).toEqual(
      [
        "TEST_CLOCK",
        "Test",
        "TestRequest",
        "TestingAssertionError",
        "TestingConfigurationError",
        "TestingError",
        "TestingModuleBuilder",
        "createAutoMock",
        "createAutoMocker",
        "createEventRecorder",
        "createSpy",
        "createTestAgent",
        "createTestApp",
        "createTestClock",
        "createTestServer",
        "createTestingModule",
        "request",
      ].sort(),
    );
    expect((testingPkg as Record<string, unknown>).default).toBeUndefined();
  });

  test("error classes inherit from TestingError and preserve class names", () => {
    const err = new testingPkg.TestingAssertionError("boom", { expected: 1, actual: 2 });
    expect(err).toBeInstanceOf(testingPkg.TestingError);
    expect(err.name).toBe("TestingAssertionError");
    expect(err.expected).toBe(1);
    expect(err.actual).toBe(2);

    const cfgErr = new testingPkg.TestingConfigurationError("bad");
    expect(cfgErr).toBeInstanceOf(testingPkg.TestingError);
    expect(cfgErr.name).toBe("TestingConfigurationError");
  });
});
