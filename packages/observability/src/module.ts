import {
  createToken,
  defineModule,
  MODULES,
  type AsyncModuleConfig,
  type DynamicModule,
  type EventBus,
  type ModuleRegistry,
  type ProviderDependency,
  type ResolvedDependencies,
} from "@sunxjs/core";
import { tagTelemetrySource } from "./internal.ts";
import type { Telemetry } from "./telemetry.ts";

/** `@sunxjs/core` 容器内共享的遥测适配器注入令牌。 */
export const TELEMETRY = createToken<Telemetry>("sunx:observability:telemetry");

/** `ObservabilityModule.forRoot()` / `forRootAsync()` 的模块行为选项。 */
export interface ObservabilityModuleOptions {
  /** 是否注册为受控全局模块，默认 `true`。 */
  readonly global?: boolean;
  /** 是否在 `onModuleInit` 自动探测并挂载已落定单例的遥测桥接，默认 `true`。 */
  readonly autoInstrument?: boolean;
}

/** `ObservabilityModule.forRootAsync()` 异步配置选项。 */
export type ObservabilityModuleAsyncOptions<D extends readonly ProviderDependency[] = readonly []> =
  AsyncModuleConfig<Telemetry, D> & ObservabilityModuleOptions;

const OBSERVABILITY_BASE_MODULE = defineModule({ name: "ObservabilityModule" });
const OBSERVABILITY_AUTO_INSTRUMENT = createToken<object>("sunx:observability:auto-instrument");
const TELEMETRY_KIND = Symbol.for("sunx:telemetry:kind");
const TELEMETRY_ATTACH = Symbol.for("sunx:telemetry:attach");

function isPlainObject(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function assertOptionalBoolean(value: unknown, field: string): boolean | undefined {
  if (value === undefined) return undefined;
  if (typeof value !== "boolean") {
    throw new TypeError(`ObservabilityModule ${field} must be a boolean.`);
  }
  return value;
}

function parseModuleOptions(options: unknown): {
  readonly global: boolean;
  readonly autoInstrument: boolean;
} {
  if (options === undefined) {
    return { global: true, autoInstrument: true };
  }
  if (!isPlainObject(options)) {
    throw new TypeError("ObservabilityModule options must be an object.");
  }
  return {
    global: assertOptionalBoolean(options.global, "global") ?? true,
    autoInstrument: assertOptionalBoolean(options.autoInstrument, "autoInstrument") ?? true,
  };
}

function validateTelemetry(telemetry: Telemetry): Telemetry {
  const methods = [
    "startSpan",
    "withSpan",
    "extractContext",
    "injectContext",
    "counter",
    "histogram",
    "gauge",
  ] as const;
  if (!telemetry || !methods.some((method) => typeof telemetry[method] === "function")) {
    throw new TypeError(
      "ObservabilityModule requires a Telemetry adapter with at least one method. Pass the adapter directly, not { telemetry }.",
    );
  }
  return telemetry;
}

async function createBridgeForKind(kind: string, telemetry: Telemetry): Promise<unknown> {
  switch (kind) {
    case "http": {
      const { httpTelemetry } = await import("./http.ts");
      return httpTelemetry(telemetry);
    }
    case "rpc": {
      const { rpcTelemetry } = await import("./rpc.ts");
      return rpcTelemetry(telemetry);
    }
    case "auth": {
      const { authTelemetry } = await import("./auth.ts");
      return authTelemetry(telemetry);
    }
    case "sql": {
      const { sqlTelemetry } = await import("./sql.ts");
      return sqlTelemetry(telemetry);
    }
    case "cache": {
      const { cacheTelemetry } = await import("./cache.ts");
      return cacheTelemetry(telemetry);
    }
    case "storage": {
      const { storageTelemetry } = await import("./storage.ts");
      return storageTelemetry(telemetry);
    }
    case "queue": {
      const { queueTelemetry } = await import("./queue/index.ts");
      return queueTelemetry(telemetry);
    }
    case "schedule": {
      const { scheduleTelemetry } = await import("./schedule.ts");
      return tagTelemetrySource(
        (events: EventBus) => scheduleTelemetry(events, telemetry),
        telemetry,
      );
    }
    case "email": {
      const { emailTelemetry } = await import("./email.ts");
      return emailTelemetry(telemetry);
    }
    case "idempotency": {
      const { idempotencyTelemetry } = await import("./idempotency.ts");
      return idempotencyTelemetry(telemetry);
    }
    case "resilience": {
      const { resilienceTelemetry } = await import("./resilience.ts");
      return resilienceTelemetry(telemetry);
    }
    default:
      return undefined;
  }
}

function createAutoInstrumentProvider() {
  return {
    provide: OBSERVABILITY_AUTO_INSTRUMENT,
    inject: [TELEMETRY, MODULES] as const,
    useFactory: (telemetry: Telemetry, modules: ModuleRegistry) => ({
      async onModuleInit(): Promise<void> {
        const singletons = modules.settledSingletons?.() ?? [];
        if (singletons.length === 0) return;
        const visited = new Set<unknown>();
        const bridges = new Map<string, unknown>();
        for (const instance of singletons) {
          if (
            instance === null ||
            (typeof instance !== "object" && typeof instance !== "function") ||
            visited.has(instance)
          ) {
            continue;
          }
          visited.add(instance);
          const record = instance as Record<PropertyKey, unknown>;
          const kind = record[TELEMETRY_KIND];
          const attach = record[TELEMETRY_ATTACH];
          if (typeof kind !== "string" || typeof attach !== "function") continue;
          let bridge: unknown;
          if (bridges.has(kind)) {
            bridge = bridges.get(kind);
          } else {
            try {
              bridge = await createBridgeForKind(kind, telemetry);
            } catch {
              bridge = undefined;
            }
            bridges.set(kind, bridge);
          }
          if (bridge === undefined) continue;
          try {
            (attach as (hook: unknown) => void).call(instance, bridge);
          } catch {
            // 旁路自动挂载失败（如已编译或版本不兼容）不阻断应用启动。
          }
        }
      },
    }),
  };
}

/**
 * 将 `Telemetry` 注册为 `@sunxjs/core` 动态模块并导出 `TELEMETRY` 令牌，
 * 默认以受控全局模块注册并在 `onModuleInit` 自动探测挂载已落定单例的观测桥接（绝不触发 lazy Provider）。
 */
export class ObservabilityModule {
  static forRoot(telemetry: Telemetry, options?: ObservabilityModuleOptions): DynamicModule {
    const validated = validateTelemetry(telemetry);
    const { global, autoInstrument } = parseModuleOptions(options);
    return {
      module: OBSERVABILITY_BASE_MODULE,
      rootToken: TELEMETRY,
      global,
      providers: [
        { provide: TELEMETRY, useValue: validated },
        ...(autoInstrument ? [createAutoInstrumentProvider()] : []),
      ],
      exports: [TELEMETRY],
    };
  }

  static forRootAsync<const D extends readonly ProviderDependency[] = readonly []>(
    options: ObservabilityModuleAsyncOptions<D>,
  ): DynamicModule {
    if (!isPlainObject(options)) {
      throw new TypeError("ObservabilityModule.forRootAsync options must be an object.");
    }
    const { global, autoInstrument } = parseModuleOptions(options);
    return {
      module: OBSERVABILITY_BASE_MODULE,
      rootToken: TELEMETRY,
      global,
      imports: [...(options.imports ?? [])],
      providers: [
        {
          provide: TELEMETRY,
          inject: (options.inject ?? []) as readonly ProviderDependency[],
          useFactory: async (...deps: unknown[]) =>
            validateTelemetry(await options.useFactory(...(deps as ResolvedDependencies<D>))),
        },
        ...(autoInstrument ? [createAutoInstrumentProvider()] : []),
      ],
      exports: [TELEMETRY],
    };
  }
}
