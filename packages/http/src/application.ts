import {
  ApplicationStateError,
  createApp,
  type Application,
  type ApplicationOptions,
  type Config,
  type EventMap,
  type ModuleInput,
} from "@sunx/core";
import { HttpDefinitionError } from "./error/errors.ts";
import { assertOptionKeys, type MiddlewareInput } from "./module/options.ts";
import { HttpServer, type InjectRequestOptions } from "./server/http-server.ts";

export interface ShutdownHooksOptions {
  /** 默认 SIGINT + SIGTERM。 */
  readonly signals?: readonly NodeJS.Signals[];
  /** 关闭完成后执行的收尾回调（例如 `await logger.close()`），无论是否由信号触发均会执行一次。 */
  readonly onAfterClose?: () => void | Promise<void>;
}

/**
 * `HttpFactory.create()` 的选项：Core Application 选项 + HTTP 启动便利项。
 * `port` 是 `listen()` 未传端口时的默认值；`shutdownHooks` 等价于立即调用
 * `app.enableShutdownHooks()`。
 */
export interface HttpFactoryOptions<
  C extends Config<any> = Config,
  E extends object = EventMap,
> extends ApplicationOptions<C, E> {
  readonly port?: number;
  readonly shutdownHooks?: boolean | ShutdownHooksOptions | readonly NodeJS.Signals[];
}

/** `listen()` 返回的已监听服务器；同时持有应用与关闭入口。 */
export type ListeningHttpServer<
  C extends Config<any> = Config,
  E extends object = EventMap,
> = HttpServer & {
  readonly app: HttpApp<C, E>;
  /** 先 stop 再 close 整个应用；幂等，等价于 `server.app.close()`。 */
  close(): Promise<void>;
};

/**
 * HTTP 应用句柄。本身就是 Core `Application`，额外提供：
 *
 * ```ts
 * const app = await HttpFactory.create(root, { logger });
 * app.use(cors(), securityHeaders());
 * app.enableShutdownHooks({ onAfterClose: () => logger.close() });
 * const server = await app.listen(3000);
 * console.log(server.url);
 * await server.close();
 * ```
 */
export interface HttpApp<
  C extends Config<any> = Config,
  E extends object = EventMap,
> extends Application<C, E> {
  /** 当前应用的 HTTP 服务器；`listen()` 后 `url`/`port` 可用。 */
  readonly server: ListeningHttpServer<C, E>;
  /** 在启动或首次 `inject()` 编译前追加全局中间件（支持 DI token、实例对象与中间件函数）。 */
  use(...middlewares: readonly MiddlewareInput[]): this;
  /** 零端口内存请求注入：不绑定 TCP 端口，完整经过路由匹配、中间件、校验与 `ErrorFilter` 管线。 */
  inject(input: Request | string | InjectRequestOptions): Promise<Response>;
  /** 向订阅指定 WebSocket topic 的全部连接广播消息；未监听时返回 `0`。 */
  publish(topic: string, data: string | ArrayBufferView | ArrayBuffer, compress?: boolean): number;
  /** 初始化已完成，启动服务器并返回带 `app` / `close()` 的 HttpServer；重复调用返回同一实例。 */
  listen(port?: number): Promise<ListeningHttpServer<C, E>>;
  /** 安装 SIGINT/SIGTERM 优雅关闭与可选 `onAfterClose` 钩子；幂等。 */
  enableShutdownHooks(options?: ShutdownHooksOptions | readonly NodeJS.Signals[]): this;
  /** 停止接收新请求并在途请求收敛后返回；不关闭应用。 */
  drain(): Promise<void>;
  /** 标准异步释放协议（支持 `await using app = await HttpFactory.create(...)`），等价于 `close()`。 */
  [Symbol.asyncDispose](): Promise<void>;
}

const DEFAULT_SIGNALS: readonly NodeJS.Signals[] = Object.freeze(["SIGINT", "SIGTERM"]);

/** 创建、初始化 Core 应用并绑定 HttpServer；不会开始监听。 */
export class HttpFactory {
  static async create<C extends Config<any> = Config, E extends object = EventMap>(
    root: ModuleInput,
    options: HttpFactoryOptions<C, E> = {},
  ): Promise<HttpApp<C, E>> {
    assertOptionKeys("HttpFactory.create", options, [
      "port",
      "shutdownHooks",
      "logger",
      "diagnostics",
      "config",
      "events",
      "closeTimeout",
      "overrides",
    ]);
    const { port, shutdownHooks, ...applicationOptions } = options;
    const app = createApp<C, E>(root, applicationOptions);

    try {
      await app.init();
    } catch (cause) {
      try {
        await app.close();
      } catch {
        /* 保留原始初始化失败原因 */
      }
      throw cause;
    }

    let server: HttpServer;
    try {
      server = app.get(HttpServer);
      if (port !== undefined) server.setPort(port);
    } catch (cause) {
      try {
        await app.close();
      } catch {
        /* 保留原始查找失败原因 */
      }
      if (cause instanceof HttpDefinitionError) throw cause;
      throw new HttpDefinitionError(
        "HttpFactory.create() requires the root module to import HttpModule.forRoot()/forRootAsync().",
        { cause },
      );
    }

    let closing: Promise<void> | undefined;
    let listening: Promise<ListeningHttpServer<C, E>> | undefined;
    /** 仅追踪由 `listen()` 触发的 `app.start()` 过程，供并发 `close()` 安全等待而避免死锁。 */
    let starting: Promise<void> | undefined;
    let removeSignals = (): void => {};
    let afterCloseHook: (() => void | Promise<void>) | undefined;
    let afterCloseExecuted = false;
    const installedSignals: NodeJS.Signals[] = [];
    const closeApplication = app.close.bind(app);

    const httpApp = app as HttpApp<C, E>;
    const attachedServer = server as ListeningHttpServer<C, E>;
    const close = (): Promise<void> => {
      if (closing) return closing;
      // 若外部直接调用了 `app.start()` 处于不可关闭的过渡态，拒绝但不缓存为永久失败，允许后续重试。
      if (!starting && (app.state === "initializing" || app.state === "starting")) {
        return Promise.reject(
          new ApplicationStateError(`Cannot close application in state "${app.state}".`),
        );
      }
      listening = undefined;
      const pendingStart = starting;
      let run: Promise<void> | undefined;
      run = (async () => {
        removeSignals();
        if (pendingStart) await pendingStart;
        // Core `app.close()` 内部已按顺序执行 shutdown → closeScopes → destroy，
        // 若 `app.stop()` 已运行过则幂等跳过重复 shutdown，并完整聚合各阶段错误而不互相掩盖。
        let primaryError: unknown;
        let hasPrimaryError = false;
        try {
          await closeApplication();
        } catch (cause) {
          if (cause instanceof ApplicationStateError && closing === run) {
            closing = undefined;
            throw cause;
          }
          primaryError = cause;
          hasPrimaryError = true;
        }
        if (afterCloseHook && !afterCloseExecuted) {
          afterCloseExecuted = true;
          try {
            await afterCloseHook();
          } catch (hookError) {
            if (hasPrimaryError) {
              app.logger.error("HTTP application onAfterClose hook failed.", hookError, {
                package: "http",
                event: "http.app.afterCloseFailed",
              });
            } else {
              throw hookError;
            }
          }
        }
        if (hasPrimaryError) throw primaryError;
      })();
      closing = run;
      return run;
    };

    Object.defineProperties(server, {
      app: { value: httpApp, enumerable: false, configurable: false },
      close: { value: () => close(), enumerable: false, configurable: false },
    });

    const listen = (listenPort?: number): Promise<ListeningHttpServer<C, E>> => {
      if (app.state === "starting" || app.state === "running") {
        const existing = listening ?? (server.url ? Promise.resolve(attachedServer) : undefined);
        if (existing) {
          if (listenPort === undefined || (listenPort === 0 && server.requestedPort === 0))
            return existing;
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
      if (app.state !== "initialized") {
        return Promise.reject(
          new ApplicationStateError(`Cannot listen in application state "${app.state}".`),
        );
      }
      const target = listenPort ?? port;
      if (target !== undefined) {
        try {
          server.setPort(target);
        } catch (cause) {
          return Promise.reject(cause);
        }
      }
      const startPromise = app.start();
      const startSettled = startPromise.then(
        () => undefined,
        () => undefined,
      );
      starting = startSettled;
      let currentListen: Promise<ListeningHttpServer<C, E>> | undefined;
      currentListen = (async () => {
        try {
          await startPromise;
          if (!server.url) throw new HttpDefinitionError("HTTP server started without a URL.");
          return attachedServer;
        } catch (cause) {
          try {
            await close();
          } catch {
            /* 保留原始启动失败 */
          }
          throw cause;
        } finally {
          if (starting === startSettled) starting = undefined;
          if (listening === currentListen && app.state !== "running") listening = undefined;
        }
      })();
      listening = currentListen;
      return currentListen;
    };

    const enableShutdownHooks = (
      hookOptions?: ShutdownHooksOptions | readonly NodeJS.Signals[],
    ): HttpApp<C, E> => {
      const normalized: ShutdownHooksOptions = Array.isArray(hookOptions)
        ? { signals: hookOptions as readonly NodeJS.Signals[] }
        : ((hookOptions ?? {}) as ShutdownHooksOptions);
      if (normalized.onAfterClose !== undefined && afterCloseHook === undefined) {
        afterCloseHook = normalized.onAfterClose;
      }
      if (installedSignals.length > 0) return httpApp;
      const signals = normalized.signals ?? DEFAULT_SIGNALS;
      if (signals.length === 0) return httpApp;
      const shutdown = (): void => {
        void close().catch((cause) => {
          app.logger.error("HTTP application shutdown failed.", cause, {
            package: "http",
            event: "http.app.shutdownFailed",
          });
        });
      };
      for (const signal of signals) {
        process.once(signal, shutdown);
        installedSignals.push(signal);
      }
      removeSignals = () => {
        for (const signal of installedSignals.splice(0)) process.off(signal, shutdown);
      };
      return httpApp;
    };

    const use = (...middlewares: readonly MiddlewareInput[]): HttpApp<C, E> => {
      server.use(...middlewares);
      return httpApp;
    };

    Object.defineProperties(app, {
      server: { value: attachedServer, enumerable: true, configurable: false },
      use: { value: use, enumerable: false, configurable: false },
      inject: {
        value: (input: Request | string | InjectRequestOptions) => server.fetch(input),
        enumerable: false,
        configurable: false,
      },
      publish: {
        value: (topic: string, data: string | ArrayBufferView | ArrayBuffer, compress?: boolean) =>
          server.publish(topic, data, compress),
        enumerable: false,
        configurable: false,
      },
      close: { value: close, enumerable: false, configurable: false },
      [Symbol.asyncDispose]: { value: () => close(), enumerable: false, configurable: false },
      listen: { value: listen, enumerable: false, configurable: false },
      enableShutdownHooks: { value: enableShutdownHooks, enumerable: false, configurable: false },
      drain: { value: () => server.drain(), enumerable: false, configurable: false },
    });

    if (shutdownHooks) {
      enableShutdownHooks(shutdownHooks === true ? undefined : shutdownHooks);
    }
    return httpApp;
  }
}
