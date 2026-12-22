import type { Application } from "@sunxjs/core";
import { TestingConfigurationError } from "./errors.ts";
import { createTestAgent, request, type TestAgent, type TestClient } from "./http-client/index.ts";

/** 运行在随机本地端口（`127.0.0.1:0`）上的真实 HTTP/WebSocket 测试服务器。 */
export interface TestServer {
  readonly port: number;
  readonly url: string;
  httpUrl(path?: string): string;
  wsUrl(path?: string): string;
  request(): TestClient;
  agent(): TestAgent;
  close(): Promise<void>;
  [Symbol.asyncDispose](): Promise<void>;
}

interface HttpServerLike {
  readonly port?: number;
  setPort(port: number): void;
  drain?(): Promise<void>;
  dispose?(): Promise<void>;
}

interface ListenableAppLike {
  listen(port?: number): Promise<{ readonly port?: number; close(): Promise<void> }>;
  get<T>(token: any): T;
}

function joinUrl(base: string, path: string): string {
  const normalized = path.startsWith("/") ? path : `/${path}`;
  return `${base}${normalized}`;
}

/**
 * 在随机空闲端口（默认 `port: 0`）上启动真实 Bun HTTP/WS 测试服务器。
 * 支持 `await using server = await createTestServer(app)` 自动释放端口。
 */
export async function createTestServer(
  app: Application<any, any> | ListenableAppLike,
  options: { readonly port?: number } = {},
): Promise<TestServer> {
  const portOption = options.port ?? 0;

  if ("eventsRecorder" in app && typeof (app as { listen?: unknown }).listen === "function") {
    // TestingApp: delegate so TestingApp tracks the server for automatic cleanup on app.close().
    return (app as unknown as { listen(port?: number): Promise<TestServer> }).listen(portOption);
  }

  let boundPort: number | undefined;
  let closeHandle: (() => Promise<void>) | undefined;

  if ("server" in app && app.server && typeof (app as ListenableAppLike).listen === "function") {
    // HttpApp
    const listening = await (app as ListenableAppLike).listen(portOption);
    boundPort = listening?.port ?? (app.server as { port?: number }).port;
    closeHandle = async () => {
      if (
        "state" in app &&
        (app as { state?: string }).state === "running" &&
        typeof (app as { stop?: () => Promise<void> }).stop === "function"
      ) {
        await (app as { stop(): Promise<void> }).stop();
      } else {
        await listening.close();
      }
    };
  } else {
    let httpServerToken: any;
    try {
      const httpPkg = await import("@sunxjs/http");
      httpServerToken = httpPkg.HttpServer;
    } catch (cause) {
      throw new TestingConfigurationError(
        'createTestServer() requires "@sunxjs/http" to be installed when passing a Core Application.',
        { cause },
      );
    }

    let server: HttpServerLike;
    try {
      server = (app as { get(token: unknown): unknown }).get(httpServerToken) as HttpServerLike;
    } catch (cause) {
      throw new TestingConfigurationError(
        "createTestServer() requires the application to import HttpModule.forRoot()/forRootAsync().",
        { cause },
      );
    }

    const coreApp = app as Application<any, any>;
    if (coreApp.state === "initialized") {
      server.setPort(portOption);
      await coreApp.start();
    } else if (coreApp.state === "running") {
      if (portOption !== 0 && server.port !== portOption) {
        throw new TestingConfigurationError(
          `Application is already running on port ${server.port}; cannot listen on ${portOption}.`,
        );
      }
    } else {
      throw new TestingConfigurationError(
        `createTestServer() requires application in "initialized" or "running" state, got "${coreApp.state}".`,
      );
    }

    boundPort = server.port;
    closeHandle = async () => {
      // 仅关闭 HTTP 监听器，避免调用外部 TestingApp / Core Application 的 coreApp.stop()。
      if (typeof server.drain === "function") {
        await server.drain();
      } else if (typeof server.dispose === "function") {
        await server.dispose();
      }
    };
  }

  if (typeof boundPort !== "number" || !Number.isInteger(boundPort) || boundPort <= 0) {
    throw new TestingConfigurationError("Failed to determine bound port for TestServer.");
  }

  const baseUrl = `http://127.0.0.1:${boundPort}`;
  const wsBaseUrl = `ws://127.0.0.1:${boundPort}`;
  let closed = false;

  const close = async (): Promise<void> => {
    if (closed) return;
    closed = true;
    await closeHandle?.();
  };

  return {
    port: boundPort,
    url: baseUrl,
    httpUrl: (path = "/") => joinUrl(baseUrl, path),
    wsUrl: (path = "/") => joinUrl(wsBaseUrl, path),
    request: () => request(baseUrl),
    agent: () => createTestAgent(baseUrl),
    close,
    [Symbol.asyncDispose]: close,
  };
}
