// @sunxjs/transform-ignore
import { compileTrustedProxies, type CompiledTrustedProxies } from "../context/ip.ts";
import { HttpDefinitionError } from "../errors/index.ts";
import type { HttpModuleOptions } from "../module.ts";
import { assertOptionKeys } from "../option-keys.ts";
import { normalizePrefix } from "../routing/path.ts";
import {
  createSessionManager,
  DISABLED_SESSION_MANAGER,
  type SessionManager,
} from "../session/index.ts";
import type { ResponseSchemaMode } from "../validation/index.ts";
import type { WebSocketPubSubAdapter } from "../ws/pubsub.ts";
import {
  DEFAULT_IDLE_SHRINK_MS,
  DEFAULT_ROUTE_LOW_WATER,
  DEFAULT_ROUTE_POOL_MAX,
  type NormalizedPoolConfig,
} from "./pool-registry.ts";
import { checkPort } from "./utils.ts";
import { isBoolean, isFunc, isString } from "@sunxjs/core/internal";

export interface ParsedHttpServerOptions {
  readonly requestedPort: number;
  readonly prefix: string | undefined;
  readonly trustedProxies: CompiledTrustedProxies;
  readonly timeout: number;
  readonly responseMode: ResponseSchemaMode;
  readonly logRoutes: boolean;
  readonly banner: boolean;
  readonly drainDelay: number;
  readonly shutdownTimeout: number;
  readonly pool: NormalizedPoolConfig;
  readonly sessionManager: SessionManager;
  readonly wsPubSub: WebSocketPubSubAdapter | undefined;
}

export function parseHttpServerOptions(options: HttpModuleOptions): ParsedHttpServerOptions {
  assertOptionKeys("HttpModule", options, [
    "imports",
    "prefix",
    "controllers",
    "gateways",
    "middleware",
    "modules",
    "server",
    "session",
    "shutdown",
    "pool",
    "websocket",
    "onError",
    "onSettled",
    "timeout",
    "responseMode",
    "logRoutes",
    "banner",
  ]);
  if (options.server !== undefined) {
    assertOptionKeys("HttpModule.server", options.server, [
      "port",
      "hostname",
      "reusePort",
      "tls",
      "idleTimeout",
      "maxRequestBodySize",
      "development",
      "trustedProxies",
    ]);
  }
  if (options.shutdown !== undefined) {
    assertOptionKeys("HttpModule.shutdown", options.shutdown, [
      "drainDelay",
      "timeout",
      "allowDuringDrain",
    ]);
  }
  if (options.pool !== undefined) {
    assertOptionKeys("HttpModule.pool", options.pool, [
      "maxPerRoute",
      "idleLowWater",
      "idleShrinkMs",
    ]);
  }
  if (options.websocket !== undefined) {
    assertOptionKeys("HttpModule.websocket", options.websocket, ["pubsub"]);
    const ps = options.websocket.pubsub;
    if (ps !== undefined && (!isFunc(ps.publish) || !isFunc(ps.subscribe))) {
      throw new HttpDefinitionError(
        "HttpModule.websocket.pubsub must implement publish() and subscribe().",
      );
    }
  }
  const maxPerRoute = options.pool?.maxPerRoute ?? DEFAULT_ROUTE_POOL_MAX;
  const idleLowWater = options.pool?.idleLowWater ?? DEFAULT_ROUTE_LOW_WATER;
  const idleShrinkMs = options.pool?.idleShrinkMs ?? DEFAULT_IDLE_SHRINK_MS;
  if (!Number.isInteger(maxPerRoute) || maxPerRoute < 0) {
    throw new HttpDefinitionError("pool.maxPerRoute must be a non-negative integer.");
  }
  if (!Number.isInteger(idleLowWater) || idleLowWater < 0) {
    throw new HttpDefinitionError("pool.idleLowWater must be a non-negative integer.");
  }
  if (!Number.isFinite(idleShrinkMs) || idleShrinkMs < 0) {
    throw new HttpDefinitionError("pool.idleShrinkMs must be a non-negative number.");
  }
  if (options.onSettled !== undefined && !isFunc(options.onSettled)) {
    throw new HttpDefinitionError("HttpModuleOptions.onSettled must be a function.");
  }
  const timeout = options.timeout ?? 0;
  const shutdownTimeout = options.shutdown?.timeout ?? 10_000;
  const drainDelay = options.shutdown?.drainDelay ?? 0;
  if (!Number.isFinite(timeout) || timeout < 0)
    throw new HttpDefinitionError("timeout must be a non-negative number.");
  if (!Number.isFinite(shutdownTimeout) || shutdownTimeout <= 0)
    throw new HttpDefinitionError("shutdown.timeout must be a positive number.");
  if (!Number.isFinite(drainDelay) || drainDelay < 0)
    throw new HttpDefinitionError("shutdown.drainDelay must be a non-negative number.");
  if (
    options.shutdown?.allowDuringDrain !== undefined &&
    !isFunc(options.shutdown.allowDuringDrain)
  ) {
    throw new HttpDefinitionError("shutdown.allowDuringDrain must be a function.");
  }
  if (options.server?.port !== undefined) checkPort(options.server.port);
  if (options.server?.reusePort !== undefined && !isBoolean(options.server.reusePort)) {
    throw new HttpDefinitionError("HttpModule.server.reusePort must be a boolean.");
  }
  if (options.prefix !== undefined && !isString(options.prefix)) {
    throw new HttpDefinitionError("HttpModuleOptions.prefix must be a string.");
  }
  const responseMode = options.responseMode ?? "strip";
  if (responseMode !== "strip" && responseMode !== "validate" && responseMode !== "none") {
    throw new HttpDefinitionError(
      'HttpModuleOptions.responseMode must be "strip", "validate", or "none".',
    );
  }
  if (options.logRoutes !== undefined && !isBoolean(options.logRoutes)) {
    throw new HttpDefinitionError("HttpModuleOptions.logRoutes must be a boolean.");
  }
  if (options.banner !== undefined && !isBoolean(options.banner)) {
    throw new HttpDefinitionError("HttpModuleOptions.banner must be a boolean.");
  }
  const env = process.env.NODE_ENV;
  const normPrefix = options.prefix ? normalizePrefix(options.prefix) : undefined;
  return {
    requestedPort: options.server?.port ?? 3000,
    prefix: normPrefix === "/" ? undefined : normPrefix,
    trustedProxies: compileTrustedProxies(options.server?.trustedProxies),
    timeout,
    responseMode,
    logRoutes: options.logRoutes ?? true,
    banner: options.banner ?? (env !== "production" && env !== "test"),
    drainDelay,
    shutdownTimeout,
    pool: { maxPerRoute, idleLowWater: Math.min(idleLowWater, maxPerRoute), idleShrinkMs },
    sessionManager:
      options.session === false
        ? (DISABLED_SESSION_MANAGER as unknown as SessionManager)
        : createSessionManager(options.session),
    wsPubSub: options.websocket?.pubsub,
  };
}
