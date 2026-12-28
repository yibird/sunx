// @sunxjs/transform-ignore
import type { Server } from "bun";
import type { ModuleInput } from "@sunxjs/core";
import { HttpFactory, type HttpApp, type HttpFactoryOptions } from "./application.ts";

const HMR_STATE_KEY = Symbol.for("sunx:http:hmr");

interface HotServeState {
  readonly server: Server<unknown>;
  app: HttpApp;
  url: string;
  port: number;
}

interface GlobalWithHmr {
  [HMR_STATE_KEY]?: Map<string, HotServeState>;
}

/** Options for zero-port-drop hot reloading with `hotServe()`. */
export interface HotServeOptions extends HttpFactoryOptions {
  /** Logical slot key so multiple servers can hot-reload independently. Default: `"default"`. */
  readonly id?: string;
  /** Port to bind on the initial start. Default: `3000`. */
  readonly port?: number;
  /** Hostname to bind on the initial start. Default: `"127.0.0.1"`. */
  readonly hostname?: string;
}

/** Handle returned by `hotServe()` describing the live listening socket and current `HttpApp`. */
export interface HotServeHandle {
  readonly id: string;
  readonly url: string;
  readonly port: number;
  readonly app: HttpApp;
  readonly reloaded: boolean;
  close(): Promise<void>;
}

function getHmrMap(): Map<string, HotServeState> {
  const host = globalThis as unknown as GlobalWithHmr;
  return (host[HMR_STATE_KEY] ??= new Map<string, HotServeState>());
}

/**
 * Starts or hot-reloads an `HttpApp` on a persistent `Bun.Server` socket.
 * On subsequent reloads (e.g. `bun --hot`), bootstraps the new app, atomically swaps
 * the live request handler via `server.reload()`, and disposes the previous app without
 * dropping the listening port or open TCP connections.
 */
export async function hotServe(
  rootModule: ModuleInput,
  options: HotServeOptions = {},
): Promise<HotServeHandle> {
  const id = options.id ?? "default";
  const port = options.port ?? 3000;
  const hostname = options.hostname ?? "127.0.0.1";
  const map = getHmrMap();
  const existing = map.get(id);

  const nextApp = await HttpFactory.create(rootModule, {
    logger: options.logger,
    overrides: options.overrides,
    moduleOverrides: options.moduleOverrides,
    diagnostics: options.diagnostics,
    config: options.config,
    events: options.events,
    closeTimeout: options.closeTimeout,
    shutdownHooks: false,
  });

  if (existing !== undefined) {
    try {
      await nextApp.bootstrap();
    } catch (err) {
      await nextApp.close();
      throw err;
    }
    const previousApp = existing.app;
    existing.app = nextApp;
    existing.server.reload({
      fetch: (req) => existing.app.server.fetch(req),
    });
    await previousApp.close();
    return {
      id,
      url: existing.url,
      port: existing.port,
      app: nextApp,
      reloaded: true,
      close: () => stopHotServe(id),
    };
  }

  await nextApp.bootstrap();
  const state: HotServeState = {
    app: nextApp,
    server: undefined as unknown as Server<unknown>,
    url: "",
    port: 0,
  };
  const server = Bun.serve({
    port,
    hostname,
    fetch: (req) => state.app.server.fetch(req),
  });
  (state as { server: Server<unknown> }).server = server;
  state.url = server.url.href;
  state.port = server.port ?? port;
  map.set(id, state);

  return {
    id,
    url: state.url,
    port: state.port,
    app: nextApp,
    reloaded: false,
    close: () => stopHotServe(id),
  };
}

/** Stops a hot-serve listener and disposes its active `HttpApp`. */
export async function stopHotServe(id = "default"): Promise<void> {
  const map = (globalThis as unknown as GlobalWithHmr)[HMR_STATE_KEY];
  const state = map?.get(id);
  if (!state) return;
  map!.delete(id);
  try {
    state.server.stop(true);
  } finally {
    await state.app.close();
  }
}
