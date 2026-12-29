export { createApp } from "./src/application.ts";
export type { Application, ApplicationOptions } from "./src/application.ts";

export { defineModule } from "./src/module/definition.ts";
export { createToken } from "./src/token.ts";
export { DEPENDENCIES_METADATA, provideFactory } from "./src/contracts.ts";
export type {
  AliasProvider,
  AsyncModuleConfig,
  CheckedModule,
  CheckedModuleInput,
  ClassProvider,
  ClassDependencyMetadata,
  DependencyDescriptor,
  DynamicModule,
  FactoryProvider,
  Injected,
  InjectionToken,
  ModuleDefinition,
  ModuleExport,
  ModuleOverride,
  OptionalDependency,
  OptionalInjected,
  Provider,
  ProviderDependency,
  ProviderLike,
  ProviderMocker,
  ProviderScope,
  ResolvedDependencies,
  ResolvedDependency,
  ResolvedToken,
  TypedToken,
  ValueProvider,
} from "./src/contracts.ts";

export {
  findClassProviderModules,
  indexClassProviderModules,
  MODULES,
} from "./src/module/registry.ts";
export { Global, MODULE_METADATA, Module, readModuleDefinition } from "./src/module/definition.ts";
export type { ClassProviderDescriptor, ModuleRef, ModuleRegistry } from "./src/module/registry.ts";
export type { ModuleClass, ModuleOptions } from "./src/module/definition.ts";
export type { ProviderStrategy } from "./src/module/graph.ts";
export type { ModuleConstructor, ModuleInput } from "./src/contracts.ts";
export { inject } from "./src/container/inject.ts";
export type { InjectOptions } from "./src/container/inject.ts";
export { Injectable } from "./src/injectable.ts";

export { APPLICATION_LIFECYCLE } from "./src/lifecycle.ts";
export type {
  ApplicationState,
  ApplicationLifecycle,
  Disposable,
  OnApplicationBootstrap,
  OnApplicationReady,
  OnApplicationShutdown,
  OnModuleDestroy,
  OnModuleInit,
} from "./src/lifecycle.ts";

export type { ScopeContext, ScopeKind } from "./src/scope.ts";

export { Config } from "./src/config/config.ts";
export type { ConfigConstructor } from "./src/config/config.ts";
export { CONFIG_EXTENSIONS } from "./src/config/types.ts";
export { loadConfig } from "./src/config/loader.ts";
export { loadEnvConfig } from "./src/config/environment.ts";
export type {
  ConfigEnvOptions,
  ConfigEnvironment,
  ConfigExtension,
  ConfigLoadOptions,
  ConfigSchema,
  LoadedConfig,
  StandardSchemaIssue,
  StandardSchemaResult,
  StandardSchemaV1,
} from "./src/config/types.ts";

export {
  disposeDevResources,
  getDevResource,
  isDevHmrEnabled,
  retainDevResource,
  retainDevResourceSync,
} from "./src/dev-hmr.ts";

export { createLogger, LOGGER, packageLogger } from "./src/logger.ts";
export type { LogContext, Logger, LoggerOptions, LogLevel } from "./src/logger.ts";

export { createEventBus, EVENT_BUS } from "./src/event.ts";
export type { CreateEventBusOptions, EventBus, EventHandler, EventMap } from "./src/event.ts";

export type {
  DependencyEdge,
  DependencyGraphSnapshot,
  DiagnosticEvent,
  DiagnosticSink,
  ModuleNode,
  ProviderNode,
} from "./src/diagnostics.ts";

export {
  AppError,
  ApplicationStateError,
  CircularDependencyError,
  ConfigError,
  DependencyMetadataError,
  InjectionContextError,
  LifecycleError,
  ModuleCircularDependencyError,
  ModuleDefinitionError,
  ProviderCreationError,
  ProviderNotExportedError,
  ProviderNotFoundError,
  ProviderNotReadyError,
  ProviderRegistrationError,
  ScopeViolationError,
  ShutdownTimeoutError,
} from "./src/error.ts";
