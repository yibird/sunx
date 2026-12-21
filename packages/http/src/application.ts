// @sunxjs/transform-ignore
import { ApplicationStateError, createApp } from "@sunxjs/core";
import type { Application, ApplicationOptions, Config, EventMap, ModuleInput } from "@sunxjs/core";
import { HttpDefinitionError } from "./errors.ts";
import { assertOptionKeys, type MiddlewareInput } from "./module.ts";
import { HttpServer, type InjectRequestOptions } from "./server.ts";

export interface ShutdownHooksOptions {
  readonly signals?: readonly NodeJS.Signals[];
  readonly onAfterClose?: () => void | Promise<void>;
}
export interface HttpFactoryOptions<
  C extends Config<any> = Config,
  E extends object = EventMap,
> extends ApplicationOptions<C, E> {
  readonly port?: number;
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
  inject(input: Request | string | InjectRequestOptions): Promise<Response>;
  publish(topic: string, data: string | ArrayBufferView | ArrayBuffer, compress?: boolean): number;
  listen(port?: number): Promise<ListeningHttpServer<C, E>>;
  enableShutdownHooks(options?: ShutdownHooksOptions | readonly NodeJS.Signals[]): this;
  drain(): Promise<void>;
  [Symbol.asyncDispose](): Promise<void>;
}
export interface ServeOptions<C extends Config<any> = Config, E extends object = EventMap> {
  readonly application?: ApplicationOptions<C, E>;
  readonly signals?: boolean;
  readonly port?: number;
}

const DEFAULT_SIGNALS: readonly NodeJS.Signals[] = Object.freeze(["SIGINT", "SIGTERM"]);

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
      "moduleOverrides",
      "mocker",
    ]);
    const { port, shutdownHooks, ...appOptions } = options;
    const app = createApp<C, E>(root, appOptions);
    try {
      await app.init();
    } catch (cause) {
      await app.close().catch(() => undefined);
      throw cause;
    }

    let server: HttpServer;
    try {
      server = app.get(HttpServer);
      if (port !== undefined) server.setPort(port);
    } catch (cause) {
      await app.close().catch(() => undefined);
      if (cause instanceof HttpDefinitionError) throw cause;
      throw new HttpDefinitionError(
        "HttpFactory.create() requires the root module to import HttpModule.forRoot()/forRootAsync().",
        { cause },
      );
    }

    let closing: Promise<void> | undefined;
    let listening: Promise<ListeningHttpServer<C, E>> | undefined;
    let starting: Promise<void> | undefined;
    let removeSignals = (): void => {};
    let afterClose: (() => void | Promise<void>) | undefined;
    let afterCloseRan = false;
    const installed: NodeJS.Signals[] = [];
    const closeApp = app.close.bind(app);
    const httpApp = app as HttpApp<C, E>;
    const attached = server as ListeningHttpServer<C, E>;

    const close = (): Promise<void> => {
      if (closing) return closing;
      if (!starting && (app.state === "initializing" || app.state === "starting")) {
        return Promise.reject(
          new ApplicationStateError(`Cannot close application in state "${app.state}".`),
        );
      }
      listening = undefined;
      const pendingStart = starting;
      let run: Promise<void> | undefined;
      // eslint-disable-next-line prefer-const -- self-referenced after await inside IIFE
      run = (async () => {
        removeSignals();
        if (pendingStart) await pendingStart;
        let primary: unknown,
          hasPrimary = false;
        try {
          await closeApp();
        } catch (cause) {
          if (cause instanceof ApplicationStateError && closing === run) {
            closing = undefined;
            throw cause;
          }
          primary = cause;
          hasPrimary = true;
        }
        if (afterClose && !afterCloseRan) {
          afterCloseRan = true;
          try {
            await afterClose();
          } catch (err) {
            if (hasPrimary)
              app.logger.error("HTTP application onAfterClose hook failed.", err, {
                package: "http",
                event: "http.app.afterCloseFailed",
              });
            else throw err;
          }
        }
        if (hasPrimary) throw primary;
      })();
      return (closing = run);
    };

    Object.defineProperty(server, "app", { value: httpApp });
    Object.defineProperty(server, "close", { value: () => close() });

    const listen = (listenPort?: number): Promise<ListeningHttpServer<C, E>> => {
      if (app.state === "starting" || app.state === "running") {
        const existing = listening ?? (server.url ? Promise.resolve(attached) : undefined);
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
      const startP = app.start();
      const settled = startP.then(
        () => undefined,
        () => undefined,
      );
      starting = settled;
      let cur: Promise<ListeningHttpServer<C, E>> | undefined;
      // eslint-disable-next-line prefer-const -- self-referenced after await inside IIFE
      cur = (async () => {
        try {
          await startP;
          if (!server.url) throw new HttpDefinitionError("HTTP server started without a URL.");
          return attached;
        } catch (cause) {
          await close().catch(() => undefined);
          throw cause;
        } finally {
          if (starting === settled) starting = undefined;
          if (listening === cur && app.state !== "running") listening = undefined;
        }
      })();
      return (listening = cur);
    };

    const enableShutdownHooks = (
      opts?: ShutdownHooksOptions | readonly NodeJS.Signals[],
    ): HttpApp<C, E> => {
      const norm: ShutdownHooksOptions = Array.isArray(opts)
        ? { signals: opts as readonly NodeJS.Signals[] }
        : ((opts ?? {}) as ShutdownHooksOptions);
      if (norm.onAfterClose !== undefined && afterClose === undefined)
        afterClose = norm.onAfterClose;
      if (installed.length > 0) return httpApp;
      const sigs = norm.signals ?? DEFAULT_SIGNALS;
      if (!sigs.length) return httpApp;
      const onSig = () =>
        void close().catch((c) =>
          app.logger.error("HTTP application shutdown failed.", c, {
            package: "http",
            event: "http.app.shutdownFailed",
          }),
        );
      for (const s of sigs) {
        process.once(s, onSig);
        installed.push(s);
      }
      removeSignals = () => {
        for (const s of installed.splice(0)) process.off(s, onSig);
      };
      return httpApp;
    };

    Object.defineProperty(app, "server", { value: attached, enumerable: true });
    const members: Record<PropertyKey, unknown> = {
      use: (...mws: readonly MiddlewareInput[]) => {
        server.use(...mws);
        return httpApp;
      },
      inject: (i: Request | string | InjectRequestOptions) => server.fetch(i),
      publish: (t: string, d: string | ArrayBufferView | ArrayBuffer, c?: boolean) =>
        server.publish(t, d, c),
      close,
      [Symbol.asyncDispose]: () => close(),
      listen,
      enableShutdownHooks,
      drain: () => server.drain(),
    };
    for (const k of Reflect.ownKeys(members)) Object.defineProperty(app, k, { value: members[k] });
    if (shutdownHooks) enableShutdownHooks(shutdownHooks === true ? undefined : shutdownHooks);
    return httpApp;
  }
}

export async function serve<C extends Config<any> = Config, E extends object = EventMap>(
  root: ModuleInput,
  options: ServeOptions<C, E> = {},
): Promise<ListeningHttpServer<C, E>> {
  const app = await HttpFactory.create<C, E>(root, {
    ...options.application,
    ...(options.port === undefined ? {} : { port: options.port }),
    shutdownHooks: options.signals ?? false,
  });
  try {
    return await app.listen(options.port);
  } catch (cause) {
    await app.close().catch(() => undefined);
    throw cause;
  }
}
