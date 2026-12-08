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
  "ERROR_CODES",
  "EVENT_BUS",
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
  "findClassProviderModules",
  "indexClassProviderModules",
  "inject",
  "loadConfig",
  "loadEnvConfig",
  "packageLogger",
  "provideFactory",
  "readModuleDefinition",
].sort();

test("the runtime public API is a reviewed, fixed surface", () => {
  expect(Object.keys(core).sort()).toEqual(RUNTIME_EXPORTS);
  expect((core as Record<string, unknown>).default).toBeUndefined();
});

test("error codes are frozen, unique and never renamed accidentally", () => {
  expect(Object.isFrozen(core.ERROR_CODES)).toBe(true);
  expect(core.ERROR_CODES).toEqual({
    ProviderNotFound: "SWC2001",
    ProviderRegistration: "SWC2002",
    ModuleDefinition: "SWC2003",
    ModuleCircularDependency: "SWC2004",
    CircularDependency: "SWC2005",
    DependencyMetadata: "SWC2006",
    ProviderNotExported: "SWC2007",
    ApplicationState: "SWC2008",
    Lifecycle: "SWC2009",
    ApplicationStartup: "SWC2010",
    ProviderCreation: "SWC2011",
    ScopeViolation: "SWC2012",
    ShutdownTimeout: "SWC2014",
    ProviderNotReady: "SWC2015",
    InjectionContext: "SWC2016",
    Config: "SWC2017",
  });
});

test("cross-package metadata and built-in token names are fixed", () => {
  expect(Symbol.keyFor(core.DEPENDENCIES_METADATA)).toBe("sunx:deps");
  expect(String(core.LOGGER.description)).toBe("sunx:logger");
  expect(String(core.EVENT_BUS.description)).toBe("sunx:events");
  expect(typeof core.Config).toBe("function");
  expect(String(core.MODULES.description)).toBe("sunx:modules");
  expect(core.APPLICATION_LIFECYCLE.description).toBe("sunx:application-lifecycle");
});
