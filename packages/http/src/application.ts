// @sunxjs/transform-ignore
import { ApplicationStateError, Config, createApp, createLogger } from "@sunxjs/core";
import type {
  Application,
  ApplicationOptions,
  ApplicationState,
  CheckedModuleInput,
  DependencyGraphSnapshot,
  EventBus,
  EventMap,
  InjectionToken,
  LogContext,
  Logger,
  LogLevel,
  ModuleInput,
  ModuleRef,
  ScopeContext,
  ScopeKind,
} from "@sunxjs/core";
import { HttpDefinitionError } from "./errors/index.ts";
import type { MiddlewareInput } from "./module.ts";
import { assertOptionKeys } from "./option-keys.ts";
import { ATTACH_HTTP_APP, HttpServer, type InjectRequestOptions } from "./server/index.ts";
import { isArray, isString } from "@sunxjs/core/internal";

export interface ShutdownHooksOptions {
  readonly signals?: readonly NodeJS.Signals[];
  readonly onAfterClose?: () => void | Promise<void>;
}
export interface HttpFactoryOptions<
  C extends Config<any> = Config,
  E extends object = EventMap,
> extends Omit<ApplicationOptions<C, E>, "logger"> {
  readonly port?: number;
  /** 为 `true` 时在 `HttpFactory.create()` 返回前预编译路由与中间件（不绑定端口），默认 `false`。 */
  readonly autoBootstrap?: boolean;
  /** 启动监听时是否打印所有已注册路由（覆盖 `HttpModuleOptions.logRoutes`），默认 `true`。 */
  readonly logRoutes?: boolean;
  /** 启动监听时是否打印简洁的框架启动 Banner（覆盖 `HttpModuleOptions.banner`）。 */
  readonly banner?: boolean;
  /** 自定义 Logger；传 `false` 关闭输出。未传且非测试环境时默认使用带 `[Sunx]` 前缀的控制台 Logger。 */
  readonly logger?: Logger | false;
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
const STARTUP_EVENTS = new Set([
  "http.route.registered",
  "http.gateway.registered",
  "http.server.listening",
]);
const LOG_LEVELS: Readonly<Record<LogLevel, number>> = {
  debug: 10,
  info: 20,
  warn: 30,
  error: 40,
  silent: 100,
};

function formatClockTime(): string {
  const d = new Date();
  const pad = (n: number) => (n < 10 ? `0${n}` : String(n));
  return `${pad(d.getHours())}:${pad(d.getMinutes())}:${pad(d.getSeconds())}`;
}

/**
 * @internal 未配置 `LoggerModule` 且未显式传入 `options.logger` 时，`HttpFactory` 在非测试环境下提供的默认控制台 Logger：
 * 输出带 `[Sunx]` 品牌标识的简洁开发终端日志，同时隐藏启动横幅中已在正文展示的冗余结构化字段。
 */
export function createDefaultSunxHttpLogger(
  level: LogLevel = "info",
  useColor = Boolean(process.stdout?.isTTY) && !process.env.NO_COLOR,
): Logger {
  const sink = createLogger({ level });
  const threshold = LOG_LEVELS[level];
  const c = useColor
    ? (code: string, text: string) => `\x1b[${code}m${text}\x1b[0m`
    : (_code: string, text: string) => text;
  const brand = c("1;36", "[Sunx]");
  const badges = {
    debug: c("35", "DEBUG"),
    info: c("32", "INFO "),
    warn: c("33", "WARN "),
    error: c("31", "ERROR"),
  } as const;

  const build = (baseCtx: LogContext): Logger => {
    const emit = (
      lvl: "debug" | "info" | "warn" | "error",
      msg: string,
      details?: LogContext,
      err?: unknown,
    ): void => {
      if (LOG_LEVELS[lvl] < threshold) return;
      const merged = details ? { ...baseCtx, ...details } : baseCtx;
      const pkg = isString(merged.package) ? ` ${c("35", `[${merged.package}]`)}` : "";
      const time = c("90", formatClockTime());
      let line = `${brand} ${time} ${badges[lvl]}${pkg} ${msg}`;

      const event = isString(merged.event) ? merged.event : undefined;
      if (event === undefined || !STARTUP_EVENTS.has(event)) {
        const extras: string[] = [];
        for (const key of Object.keys(merged)) {
          if (key === "package" || key === "event" || merged[key] === undefined) continue;
          extras.push(`${c("36", key)}=${JSON.stringify(merged[key])}`);
        }
        if (extras.length > 0) line += ` ${extras.join(" ")}`;
      }

      if (lvl === "error") {
        sink.error(line, err);
      } else {
        sink[lvl](line);
      }
    };

    return {
      level,
      debug: (msg, details) => emit("debug", msg, details),
      info: (msg, details) => emit("info", msg, details),
      warn: (msg, details) => emit("warn", msg, details),
      error: (msg, err, details) => emit("error", msg, details, err),
      child: (details) => build({ ...baseCtx, ...details }),
    };
  };

  return build({});
}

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
    if (this.#httpServer.state !== "idle") {
      return Promise.reject(
        new ApplicationStateError(`Cannot start HTTP server in state "${this.#httpServer.state}".`),
      );
    }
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
    if (this.#closing || server.state === "draining" || server.state === "stopped") {
      return Promise.reject(
        new ApplicationStateError(
          `Cannot listen in application state "${core.state}" with HTTP server "${server.state}".`,
        ),
      );
    }
    if (core.state === "starting" || core.state === "running") {
      const existing =
        this.#listening ??
        (server.state === "listening" && server.url ? Promise.resolve(attached) : undefined);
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
        if (server.state !== "listening" || !server.url) {
          throw new ApplicationStateError(`HTTP startup ended in server state "${server.state}".`);
        }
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
    if (
      this.#closing ||
      this.#core.state === "stopped" ||
      this.#core.state === "failed" ||
      this.#core.state === "stopping"
    )
      return this;
    const norm: ShutdownHooksOptions = isArray(opts)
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
  static async create<
    C extends Config<any> = Config,
    E extends object = EventMap,
    const M extends ModuleInput = ModuleInput,
  >(
    root: M & CheckedModuleInput<NoInfer<M>>,
    options: HttpFactoryOptions<C, E> = {},
  ): Promise<HttpApp<C, E>> {
    assertOptionKeys("HttpFactory.create", options, [
      "port",
      "autoBootstrap",
      "logRoutes",
      "banner",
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
    const { port, autoBootstrap, logRoutes, banner, shutdownHooks, logger, ...restOptions } =
      options;
    const resolvedLogger: Logger =
      logger === false
        ? createLogger({ level: "silent" })
        : logger !== undefined
          ? logger
          : process.env.NODE_ENV === "test"
            ? createLogger({ level: "silent" })
            : createDefaultSunxHttpLogger("info");
    const coreApp = createApp<C, E>(root, { ...restOptions, logger: resolvedLogger });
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
      if (logRoutes !== undefined) server.setLogRoutes(logRoutes);
      if (banner !== undefined) server.setBanner(banner);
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
