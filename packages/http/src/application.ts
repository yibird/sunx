// @sunxjs/transform-ignore
import { ApplicationStateError, Config, createApp } from "@sunxjs/core";
import type {
  Application,
  ApplicationOptions,
  ApplicationState,
  DependencyGraphSnapshot,
  EventBus,
  EventMap,
  InjectionToken,
  Logger,
  ModuleInput,
  ModuleRef,
  ScopeContext,
  ScopeKind,
} from "@sunxjs/core";
import { HttpDefinitionError } from "./errors.ts";
import { assertOptionKeys, type MiddlewareInput } from "./module.ts";
import { ATTACH_HTTP_APP, HttpServer, type InjectRequestOptions } from "./server/index.ts";

export interface ShutdownHooksOptions {
  readonly signals?: readonly NodeJS.Signals[];
  readonly onAfterClose?: () => void | Promise<void>;
}
export interface HttpFactoryOptions<
  C extends Config<any> = Config,
  E extends object = EventMap,
> extends ApplicationOptions<C, E> {
  readonly port?: number;
  /** 为 `true` 时在 `HttpFactory.create()` 返回前预编译路由与中间件（不绑定端口），默认 `false`。 */
  readonly autoBootstrap?: boolean;
  readonly shutdownHooks?: boolean | ShutdownHooksOptions | readonly NodeJS.Signals[];
}
export type ListeningHttpServer<
  C extends Config<any> = Config,
  E extends object = EventMap,
> = HttpServer & { readonly app: HttpApp<C, E>; close(): Promise<void> };
export interface HttpApp<
  C extends Config<any> = Config,
  E extends object = EventMap,
> extends Application<C, E> {
  readonly server: ListeningHttpServer<C, E>;
  use(...middlewares: readonly MiddlewareInput[]): this;
  /** 仅编译路由、中间件与网关（不绑定 TCP 端口）；幂等，后续 `listen()` 直接复用。 */
  bootstrap(): Promise<this>;
  inject(input: Request | string | InjectRequestOptions): Promise<Response>;
  publish(topic: string, data: string | ArrayBufferView | ArrayBuffer, compress?: boolean): number;
  listen(port?: number): Promise<ListeningHttpServer<C, E>>;
  enableShutdownHooks(options?: ShutdownHooksOptions | readonly NodeJS.Signals[]): this;
  drain(): Promise<void>;
  [Symbol.asyncDispose](): Promise<void>;
}

const DEFAULT_SIGNALS: readonly NodeJS.Signals[] = Object.freeze(["SIGINT", "SIGTERM"]);

/**
 * 固定对象形态（Monomorphic Shape）的 HTTP 应用封装类：
 * 杜绝在运行期通过 `Object.defineProperty` 动态修改 `Application` / `HttpServer` 实例结构，
 * 让 Bun 1.5 AOT 与 JSC JIT 直接编译为静态偏移量访问与原型链单态内联。
 */
class HttpApplication<
  C extends Config<any> = Config,
  E extends object = EventMap,
> implements HttpApp<C, E> {
  readonly #core: Application<C, E>;
  readonly #httpServer: HttpServer;
  readonly #defaultPort: number | undefined;
  readonly server: ListeningHttpServer<C, E>;
  #closing: Promise<void> | undefined = undefined;
  #listening: Promise<ListeningHttpServer<C, E>> | undefined = undefined;
  #starting: Promise<void> | undefined = undefined;
  #removeSignals: (() => void) | undefined = undefined;
  #afterClose: (() => void | Promise<void>) | undefined = undefined;
  #afterCloseRan = false;
  readonly #installedSignals: NodeJS.Signals[] = [];

  constructor(core: Application<C, E>, httpServer: HttpServer, defaultPort: number | undefined) {
    this.#core = core;
    this.#httpServer = httpServer;
    this.#defaultPort = defaultPort;
    const attached = httpServer as ListeningHttpServer<C, E>;
    this.server = attached;
    httpServer[ATTACH_HTTP_APP](this, () => this.close());
  }

  get state(): ApplicationState {
    return this.#core.state;
  }
  get logger(): Logger {
    return this.#core.logger;
  }
  get config(): C {
    return this.#core.config;
  }
  get events(): EventBus<E> {
    return this.#core.events;
  }

  init(): Promise<void> {
    return this.#core.init();
  }
  start(): Promise<void> {
    return this.#core.start();
  }
  stop(): Promise<void> {
    return this.#core.stop();
  }

  get(token: typeof Config): Config;
  get<T>(token: InjectionToken<T>): T;
  get<T>(token: InjectionToken<T>): T {
    return this.#core.get(token);
  }

  resolve(token: typeof Config): Promise<Config>;
  resolve<T>(token: InjectionToken<T>): Promise<T>;
  resolve<T>(token: InjectionToken<T>): Promise<T> {
    return this.#core.resolve(token);
  }

  createScope(kind?: ScopeKind): ScopeContext {
    return this.#core.createScope(kind);
  }
  graph(): DependencyGraphSnapshot {
    return this.#core.graph();
  }
  module(definition: ModuleInput): ModuleRef {
    return this.#core.module(definition);
  }

  use(...middlewares: readonly MiddlewareInput[]): this {
    this.#httpServer.use(...middlewares);
    return this;
  }

  async bootstrap(): Promise<this> {
    await this.#httpServer.bootstrap();
    return this;
  }

  inject(input: Request | string | InjectRequestOptions): Promise<Response> {
    return this.#httpServer.fetch(input);
  }

  publish(topic: string, data: string | ArrayBufferView | ArrayBuffer, compress?: boolean): number {
    return this.#httpServer.publish(topic, data, compress);
  }

  drain(): Promise<void> {
    return this.#httpServer.drain();
  }

  [Symbol.asyncDispose](): Promise<void> {
    return this.close();
  }

  close(): Promise<void> {
    if (this.#closing !== undefined) return this.#closing;
    const core = this.#core;
    if (
      this.#starting === undefined &&
      (core.state === "initializing" || core.state === "starting")
    ) {
      return Promise.reject(
        new ApplicationStateError(`Cannot close application in state "${core.state}".`),
      );
    }
    this.#listening = undefined;
    const pendingStart = this.#starting;
    let run: Promise<void> | undefined;
    // eslint-disable-next-line prefer-const -- self-referenced after await inside IIFE
    run = (async () => {
      const detach = this.#removeSignals;
      this.#removeSignals = undefined;
      detach?.();
      if (pendingStart !== undefined) await pendingStart;
      let primary: unknown;
      let hasPrimary = false;
      try {
        await core.close();
      } catch (cause) {
        if (cause instanceof ApplicationStateError && this.#closing === run) {
          this.#closing = undefined;
          throw cause;
        }
        primary = cause;
        hasPrimary = true;
      }
      const afterClose = this.#afterClose;
      if (afterClose !== undefined && !this.#afterCloseRan) {
        this.#afterCloseRan = true;
        try {
          await afterClose();
        } catch (err) {
          if (hasPrimary) {
            core.logger.error("HTTP application onAfterClose hook failed.", err, {
              package: "http",
              event: "http.app.afterCloseFailed",
            });
          } else {
            throw err;
          }
        }
      }
      if (hasPrimary) throw primary;
    })();
    this.#closing = run;
    return run;
  }

  listen(listenPort?: number): Promise<ListeningHttpServer<C, E>> {
    const core = this.#core;
    const server = this.#httpServer;
    const attached = this.server;
    if (core.state === "starting" || core.state === "running") {
      const existing = this.#listening ?? (server.url ? Promise.resolve(attached) : undefined);
      if (existing !== undefined) {
        if (listenPort === undefined || (listenPort === 0 && server.requestedPort === 0)) {
          return existing;
        }
        return existing.then((bound) => {
          if (bound.port !== listenPort) {
            throw new HttpDefinitionError(
              `HTTP server is listening on port ${bound.port}; cannot listen on ${listenPort}.`,
            );
          }
          return bound;
        });
      }
    }
    if (core.state !== "initialized") {
      return Promise.reject(
        new ApplicationStateError(`Cannot listen in application state "${core.state}".`),
      );
    }
    const target = listenPort ?? this.#defaultPort;
    if (target !== undefined) {
      try {
        server.setPort(target);
      } catch (cause) {
        return Promise.reject(cause);
      }
    }
    const startP = core.start();
    const settled = startP.then(
      () => undefined,
      () => undefined,
    );
    this.#starting = settled;
    let cur: Promise<ListeningHttpServer<C, E>> | undefined;
    // eslint-disable-next-line prefer-const -- self-referenced after await inside IIFE
    cur = (async () => {
      try {
        await startP;
        if (!server.url) throw new HttpDefinitionError("HTTP server started without a URL.");
        return attached;
      } catch (cause) {
        await this.close().catch(() => undefined);
        throw cause;
      } finally {
        if (this.#starting === settled) this.#starting = undefined;
        if (this.#listening === cur && core.state !== "running") this.#listening = undefined;
      }
    })();
    this.#listening = cur;
    return cur;
  }

  enableShutdownHooks(opts?: ShutdownHooksOptions | readonly NodeJS.Signals[]): this {
    const norm: ShutdownHooksOptions = Array.isArray(opts)
      ? { signals: opts as readonly NodeJS.Signals[] }
      : ((opts ?? {}) as ShutdownHooksOptions);
    if (norm.onAfterClose !== undefined && this.#afterClose === undefined) {
      this.#afterClose = norm.onAfterClose;
    }
    if (this.#installedSignals.length > 0) return this;
    const sigs = norm.signals ?? DEFAULT_SIGNALS;
    if (sigs.length === 0) return this;
    const onSig = () =>
      void this.close().catch((c) =>
        this.#core.logger.error("HTTP application shutdown failed.", c, {
          package: "http",
          event: "http.app.shutdownFailed",
        }),
      );
    for (const s of sigs) {
      process.once(s, onSig);
      this.#installedSignals.push(s);
    }
    this.#removeSignals = () => {
      for (const s of this.#installedSignals.splice(0)) process.off(s, onSig);
    };
    return this;
  }
}

export class HttpFactory {
  static async create<C extends Config<any> = Config, E extends object = EventMap>(
    root: ModuleInput,
    options: HttpFactoryOptions<C, E> = {},
  ): Promise<HttpApp<C, E>> {
    assertOptionKeys("HttpFactory.create", options, [
      "port",
      "autoBootstrap",
      "shutdownHooks",
      "logger",
      "diagnostics",
      "config",
      "events",
      "closeTimeout",
      "overrides",
      "moduleOverrides",
      "mocker",
    ]);
    const { port, autoBootstrap, shutdownHooks, ...appOptions } = options;
    const coreApp = createApp<C, E>(root, appOptions);
    try {
      await coreApp.init();
    } catch (cause) {
      await coreApp.close().catch(() => undefined);
      throw cause;
    }

    let server: HttpServer;
    try {
      server = coreApp.get(HttpServer);
      if (port !== undefined) server.setPort(port);
    } catch (cause) {
      await coreApp.close().catch(() => undefined);
      if (cause instanceof HttpDefinitionError) throw cause;
      throw new HttpDefinitionError(
        "HttpFactory.create() requires the root module to import HttpModule.forRoot()/forRootAsync().",
        { cause },
      );
    }

    const httpApp = new HttpApplication<C, E>(coreApp, server, port);
    if (shutdownHooks) {
      httpApp.enableShutdownHooks(shutdownHooks === true ? undefined : shutdownHooks);
    }
    if (autoBootstrap === true) {
      try {
        await server.bootstrap();
      } catch (cause) {
        await httpApp.close().catch(() => undefined);
        throw cause;
      }
    }
    return httpApp;
  }
}
