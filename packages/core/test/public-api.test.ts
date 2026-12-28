import { expect, test } from "bun:test";
import * as core from "../index.ts";

const RUNTIME_EXPORTS = [
  "APPLICATION_LIFECYCLE",
  "AppError",
  "ApplicationStateError",
  "CONFIG_EXTENSIONS",
  "CircularDependencyError",
  "Config",
  "ConfigError",
  "DEPENDENCIES_METADATA",
  "DependencyMetadataError",
  "EVENT_BUS",
  "Global",
  "InjectionContextError",
  "Injectable",
  "LOGGER",
  "MODULE_METADATA",
  "MODULES",
  "LifecycleError",
  "Module",
  "ModuleCircularDependencyError",
  "ModuleDefinitionError",
  "ProviderCreationError",
  "ProviderNotExportedError",
  "ProviderNotFoundError",
  "ProviderNotReadyError",
  "ProviderRegistrationError",
  "ScopeViolationError",
  "ShutdownTimeoutError",
  "createApp",
  "createEventBus",
  "createLogger",
  "createToken",
  "defineModule",
  "disposeDevResources",
  "findClassProviderModules",
  "getDevResource",
  "indexClassProviderModules",
  "inject",
  "isDevHmrEnabled",
  "loadConfig",
  "loadEnvConfig",
  "packageLogger",
  "provideFactory",
  "readModuleDefinition",
  "retainDevResource",
  "retainDevResourceSync",
].sort();

test("the runtime public API is a reviewed, fixed surface", () => {
  expect(Object.keys(core).sort()).toEqual(RUNTIME_EXPORTS);
  expect((core as Record<string, unknown>).default).toBeUndefined();
});

test("error classes inherit from AppError and expose stable class names", () => {
  const errorClasses = [
    core.ProviderNotFoundError,
    core.ProviderRegistrationError,
    core.ModuleDefinitionError,
    core.ModuleCircularDependencyError,
    core.CircularDependencyError,
    core.DependencyMetadataError,
    core.ProviderNotExportedError,
    core.ApplicationStateError,
    core.LifecycleError,
    core.ProviderCreationError,
    core.ScopeViolationError,
    core.ShutdownTimeoutError,
    core.ProviderNotReadyError,
    core.InjectionContextError,
    core.ConfigError,
  ];
  for (const ErrorClass of errorClasses) {
    expect(ErrorClass.prototype).toBeInstanceOf(core.AppError);
  }
});

test("cross-package metadata and built-in token names are fixed", () => {
  expect(Symbol.keyFor(core.DEPENDENCIES_METADATA)).toBe("sunx:deps");
  expect(String(core.LOGGER.description)).toBe("sunx:logger");
  expect(String(core.EVENT_BUS.description)).toBe("sunx:events");
  expect(typeof core.Config).toBe("function");
  expect(String(core.MODULES.description)).toBe("sunx:modules");
  expect(core.APPLICATION_LIFECYCLE.description).toBe("sunx:application-lifecycle");
});
