import {
  createApp,
  defineModule,
  readModuleDefinition,
  type Config,
  type DiagnosticEvent,
  type EventMap,
  type InjectionToken,
  type Logger,
  type ModuleInput,
  type ModuleOverride,
  type ProviderDependency,
  type ProviderLike,
  type ProviderMocker,
  type ProviderScope,
} from "@sunxjs/core";
import { createTestClock, TEST_CLOCK, type TestClock } from "./clock.ts";
import { TestingConfigurationError } from "./errors.ts";
import { createEventRecorder } from "./events.ts";
import { createAutoMocker } from "./mocker.ts";
import { createTestServer, type TestServer } from "./server.ts";
import type { TestingModuleMetadata, TestingCompileOptions, TestingApp } from "./module-options.ts";
import {
  isModuleClassOrDynamic,
  hasHttpMetadata,
  extractClassToken,
  providerTokenOf,
} from "./providers.ts";

/** `overrideProvider(token)` 返回的链式替换器。 */
export interface OverrideProviderBuilder<T = unknown> {
  useValue(value: T): TestingModuleBuilder;
  useClass(
    ctor: new (...args: never[]) => T,
    options?: {
      readonly inject?: readonly ProviderDependency[];
      readonly scope?: ProviderScope;
      readonly eager?: boolean;
    },
  ): TestingModuleBuilder;
  useFactory(
    factory: (...deps: any[]) => T | Promise<T>,
    options?: {
      readonly inject?: readonly ProviderDependency[];
      readonly scope?: ProviderScope;
      readonly eager?: boolean;
    },
  ): TestingModuleBuilder;
  useAlias(aliasToken: InjectionToken<T>): TestingModuleBuilder;
}

/** `overrideModule(target)` 返回的链式替换器。 */
export interface OverrideModuleBuilder {
  useModule(replacement: ModuleInput): TestingModuleBuilder;
}

/**
 * 链式测试应用构建器：支持整模块替换（`overrideModule`）、单 Token 替换（`overrideProvider`）、
 * 缺失依赖自动 Mock（`useMocker` / `useAutoMocker`）、统一虚拟时钟与内建事件录制。
 */
export class TestingModuleBuilder {
  readonly #input: ModuleInput | TestingModuleMetadata;
  readonly #isInlineMeta: boolean;
  readonly #overrides = new Map<InjectionToken, ProviderLike>();
  readonly #moduleOverrides = new Map<ModuleInput, ModuleOverride>();
  #mocker: ProviderMocker | undefined;
  #logger: Logger | undefined;
  #config: unknown;
  #clock: TestClock | undefined;

  constructor(input: ModuleInput | TestingModuleMetadata) {
    if (
      !input ||
      (typeof input !== "object" && typeof input !== "function") ||
      Array.isArray(input)
    ) {
      throw new TestingConfigurationError(
        "Test.createTestingModule() expects a ModuleInput or TestingModuleMetadata object.",
      );
    }
    this.#input = input;
    this.#isInlineMeta =
      !isModuleClassOrDynamic(input) && hasHttpMetadata(input as TestingModuleMetadata);
  }

  /** 替换单个 Provider（`useValue` / `useClass` / `useFactory` / `useAlias`）；重复调用同一 Token 时后者覆盖前者。 */
  overrideProvider<T = unknown>(token: InjectionToken<T>): OverrideProviderBuilder<T> {
    const push = (provider: ProviderLike): TestingModuleBuilder => {
      this.#overrides.set(token, provider);
      return this;
    };
    return {
      useValue: (value) => push({ provide: token, useValue: value }),
      useClass: (ctor, options) =>
        push({
          provide: token,
          useClass: ctor,
          ...(options?.inject ? { inject: options.inject } : {}),
          ...(options?.scope ? { scope: options.scope } : {}),
          ...(options?.eager !== undefined ? { eager: options.eager } : {}),
        }),
      useFactory: (factory, options) =>
        push({
          provide: token,
          useFactory: factory,
          ...(options?.inject ? { inject: options.inject } : {}),
          ...(options?.scope ? { scope: options.scope } : {}),
          ...(options?.eager !== undefined ? { eager: options.eager } : {}),
        }),
      useAlias: (aliasToken) => push({ provide: token, useAlias: aliasToken }),
    };
  }

  /** 在编译期将导入图中的 `target` 模块整体替换为 `replacement`；重复调用同一目标模块时后者覆盖前者。 */
  overrideModule(target: ModuleInput): OverrideModuleBuilder {
    return {
      useModule: (replacement: ModuleInput) => {
        this.#moduleOverrides.set(target, { target, replacement });
        return this;
      },
    };
  }

  /** 为未显式注册的非可选依赖提供兜底 Mock 工厂（返回 `undefined` 表示不接管）。 */
  useMocker(mocker: ProviderMocker): this {
    if (typeof mocker !== "function") {
      throw new TestingConfigurationError("useMocker() requires a function.");
    }
    this.#mocker = mocker;
    return this;
  }

  /** 启用自动 Spy Proxy Mock（未命中 `custom` 时自动返回 `createAutoMock()`）。 */
  useAutoMocker(custom?: ProviderMocker | ReadonlyMap<InjectionToken, unknown>): this {
    this.#mocker = createAutoMocker(custom);
    return this;
  }

  /** 注入自定义测试 Logger（如 `@sunxjs/logger/testing` 的 `createTestLogger().logger`）。 */
  useLogger(logger: Logger): this {
    this.#logger = logger;
    return this;
  }

  /** 注入配置实例或 `ConfigLoadOptions`。 */
  useConfig(config: unknown): this {
    this.#config = config;
    return this;
  }

  /** 指定测试虚拟时钟（省略时默认创建新的 `createTestClock()`）。 */
  useClock(clock: TestClock): this {
    this.#clock = clock;
    return this;
  }

  /** 编译依赖图、执行 `init()`（可选 `start()`）并返回 `TestingApp`。 */
  async compile<C extends Config<any> = Config, E extends object = EventMap>(
    options: TestingCompileOptions = {},
  ): Promise<TestingApp<C, E>> {
    const clock = this.#clock ?? createTestClock();
    const recorder = createEventRecorder<E>();

    let root: ModuleInput;
    if (this.#isInlineMeta) {
      const meta = this.#input as TestingModuleMetadata;
      let httpPkg: { HttpModule: { forRoot(opts: Record<string, unknown>): ModuleInput } };
      try {
        httpPkg = (await import("@sunxjs/http")) as unknown as typeof httpPkg;
      } catch (cause) {
        throw new TestingConfigurationError(
          'TestingModuleMetadata with controllers/gateways/middleware/prefix requires "@sunxjs/http" to be installed.',
          { cause },
        );
      }

      const providers: ProviderLike[] = [...(meta.providers ?? [])];
      const existingTokens = new Set<unknown>(providers.map(providerTokenOf));
      for (const entry of [...(meta.controllers ?? []), ...(meta.gateways ?? [])]) {
        const cls = extractClassToken(entry);
        if (cls && !existingTokens.has(cls)) {
          existingTokens.add(cls);
          providers.push(cls);
        }
      }
      if (!existingTokens.has(TEST_CLOCK)) {
        providers.push({ provide: TEST_CLOCK, useValue: clock });
      }

      const httpOpts: Record<string, unknown> = {
        ...meta.http,
        ...(meta.prefix !== undefined ? { prefix: meta.prefix } : {}),
        ...(meta.controllers !== undefined ? { controllers: meta.controllers } : {}),
        ...(meta.gateways !== undefined ? { gateways: meta.gateways } : {}),
        ...(meta.middleware !== undefined ? { middleware: meta.middleware } : {}),
      };
      const imports: ModuleInput[] = [
        ...(meta.imports ?? []),
        httpPkg.HttpModule.forRoot(httpOpts),
      ];
      root = defineModule({
        name: meta.name ?? "TestingModule",
        imports,
        providers,
        ...(meta.exports ? { exports: meta.exports } : {}),
      });
    } else if (isModuleClassOrDynamic(this.#input)) {
      // 保留原始根模块引用，确保 app.get(RootPrivateProvider) 与 createApp(Root) 行为完全一致
      root = this.#input;
    } else {
      // 普通 defineModule 对象：若未显式注册 TEST_CLOCK，按原对象语义直接编译
      readModuleDefinition(this.#input as ModuleInput);
      root = this.#input as ModuleInput;
    }

    const overrides = [...this.#overrides.values()];
    const moduleOverrides = [...this.#moduleOverrides.values()];
    const userMocker = this.#mocker;
    // 通过兜底 mocker 暴露 TEST_CLOCK，使 @Module 类、DynamicModule、defineModule 与所有子模块均可见，同时保留根模块引用与私有 Provider。
    const mocker: ProviderMocker = (token) => {
      if (token === TEST_CLOCK) return clock;
      return userMocker?.(token);
    };

    const app = createApp<C, E>(root, {
      ...(overrides.length > 0 ? { overrides } : {}),
      ...(moduleOverrides.length > 0 ? { moduleOverrides } : {}),
      mocker,
      ...(this.#logger ? { logger: this.#logger } : {}),
      ...(this.#config !== undefined ? { config: this.#config as any } : {}),
      ...(options.closeTimeout !== undefined ? { closeTimeout: options.closeTimeout } : {}),
      ...(options.diagnostics ? { diagnostics: options.diagnostics } : {}),
      events: recorder.bus,
    });

    const servers: TestServer[] = [];
    let httpServerToken: any;
    let httpServerResolved = false;

    const resolveHttpServerToken = async (required: boolean): Promise<any> => {
      if (!httpServerResolved) {
        try {
          const httpPkg = await import("@sunxjs/http");
          httpServerToken = httpPkg.HttpServer;
          httpServerResolved = true;
        } catch (cause) {
          if (required) {
            throw new TestingConfigurationError(
              'TestingApp.inject() requires "@sunxjs/http" to be installed.',
              { cause },
            );
          }
          return undefined;
        }
      }
      return httpServerToken;
    };

    const getHttpServer = async () => {
      const token = await resolveHttpServerToken(true);
      try {
        return app.get<{
          fetch(input: unknown): Promise<Response>;
          bootstrap?(): Promise<void>;
        }>(token);
      } catch (cause) {
        throw new TestingConfigurationError(
          "TestingApp.inject() requires HttpModule.forRoot()/forRootAsync() to be imported.",
          { cause },
        );
      }
    };

    const runBootstrap = async (): Promise<void> => {
      const token = await resolveHttpServerToken(false);
      if (token === undefined) return;
      let server: { bootstrap?(): Promise<void> } | undefined;
      try {
        server = app.get<{ bootstrap?(): Promise<void> }>(token);
      } catch {
        return;
      }
      if (server && typeof server.bootstrap === "function") {
        await server.bootstrap();
      }
    };

    try {
      await app.init();
      if (options.bootstrap) {
        await runBootstrap();
      }
      if (options.start) {
        await app.start();
      }
    } catch (cause) {
      await app.close().catch(() => {});
      throw cause;
    }

    const closeAll = async (): Promise<void> => {
      while (servers.length > 0) {
        const srv = servers.pop()!;
        await srv.close().catch(() => {});
      }
      await app.close();
    };

    const testingApp: TestingApp<C, E> = {
      get state() {
        return app.state;
      },
      get logger() {
        return app.logger;
      },
      get config() {
        return app.config;
      },
      get events() {
        return app.events;
      },
      eventsRecorder: recorder,
      clock,
      init: () => app.init(),
      start: () => app.start(),
      stop: () => app.stop(),
      close: closeAll,
      [Symbol.asyncDispose]: closeAll,
      get: ((token: any) => app.get(token)) as TestingApp<C, E>["get"],
      resolve: ((token: any) => app.resolve(token)) as TestingApp<C, E>["resolve"],
      createScope: (kind) => app.createScope(kind),
      graph: () => app.graph(),
      module: (definition) => app.module(definition),
      bootstrap: async () => {
        await runBootstrap();
        return testingApp;
      },
      inject: async (input: unknown): Promise<Response> => {
        const server = await getHttpServer();
        return server.fetch(input);
      },
      listen: async (port = 0): Promise<TestServer> => {
        const server = await createTestServer(app, { port });
        servers.push(server);
        return server;
      },
    };

    return testingApp;
  }
}

/** 创建 `TestingModuleBuilder`。 */
export function createTestingModule(
  rootOrMetadata: ModuleInput | TestingModuleMetadata,
): TestingModuleBuilder {
  return new TestingModuleBuilder(rootOrMetadata);
}

/** 一步式编译并启动测试应用（支持 `overrides`、`moduleOverrides`、`mocker`、`logger`、`config`、`clock`）。 */
export async function createTestApp<C extends Config<any> = Config, E extends object = EventMap>(
  rootOrMetadata: ModuleInput | TestingModuleMetadata,
  options: {
    readonly overrides?: readonly ProviderLike[];
    readonly moduleOverrides?: readonly ModuleOverride[];
    readonly mocker?: ProviderMocker;
    readonly logger?: Logger;
    readonly config?: unknown;
    readonly clock?: TestClock;
    readonly bootstrap?: boolean;
    readonly start?: boolean;
    readonly closeTimeout?: number;
    readonly diagnostics?: (event: DiagnosticEvent) => void;
  } = {},
): Promise<TestingApp<C, E>> {
  const builder = new TestingModuleBuilder(rootOrMetadata);
  for (const ov of options.overrides ?? []) {
    const token = providerTokenOf(ov) as InjectionToken;
    if (typeof ov === "function") {
      builder.overrideProvider(token).useClass(ov as new (...args: never[]) => unknown);
    } else if ("useValue" in ov) {
      builder.overrideProvider(token).useValue(ov.useValue);
    } else if ("useClass" in ov) {
      builder.overrideProvider(token).useClass(ov.useClass as new (...args: never[]) => unknown, {
        inject: ov.inject,
        scope: ov.scope,
        eager: ov.eager,
      });
    } else if ("useFactory" in ov) {
      builder.overrideProvider(token).useFactory(ov.useFactory, {
        inject: ov.inject,
        scope: ov.scope,
        eager: ov.eager,
      });
    } else if ("useAlias" in ov) {
      builder.overrideProvider(token).useAlias(ov.useAlias);
    }
  }
  for (const mo of options.moduleOverrides ?? []) {
    builder.overrideModule(mo.target).useModule(mo.replacement);
  }
  if (options.mocker) builder.useMocker(options.mocker);
  if (options.logger) builder.useLogger(options.logger);
  if (options.config !== undefined) builder.useConfig(options.config);
  if (options.clock) builder.useClock(options.clock);
  return builder.compile<C, E>({
    bootstrap: options.bootstrap,
    start: options.start,
    closeTimeout: options.closeTimeout,
    diagnostics: options.diagnostics,
  });
}

/** 面向 Bunavel/Nest 风格的静态入口。 */
export const Test = Object.freeze({
  createTestingModule,
});
