import {
  createToken,
  defineModule,
  type AsyncModuleConfig,
  type DynamicModule,
  type ProviderDependency,
  type ResolvedDependencies,
} from "@sunxjs/core";
import type { Telemetry } from "./telemetry.ts";

/** `@sunxjs/core` 容器内共享的遥测适配器注入令牌。 */
export const TELEMETRY = createToken<Telemetry>("sunx:observability:telemetry");

/** `ObservabilityModule.forRootAsync()` 异步配置选项。 */
export type ObservabilityModuleAsyncOptions<D extends readonly ProviderDependency[] = readonly []> =
  AsyncModuleConfig<Telemetry, D>;

const OBSERVABILITY_BASE_MODULE = defineModule({ name: "ObservabilityModule" });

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

/**
 * 将 `Telemetry` 注册为 `@sunxjs/core` 动态模块并导出 `TELEMETRY` 令牌，
 * 便于业务模块通过 DI 统一共享 `composeTelemetry(otel, prometheus)` 实例。
 */
export class ObservabilityModule {
  static forRoot(telemetry: Telemetry): DynamicModule {
    return {
      module: OBSERVABILITY_BASE_MODULE,
      rootToken: TELEMETRY,
      providers: [{ provide: TELEMETRY, useValue: validateTelemetry(telemetry) }],
      exports: [TELEMETRY],
    };
  }

  static forRootAsync<const D extends readonly ProviderDependency[] = readonly []>(
    options: ObservabilityModuleAsyncOptions<D>,
  ): DynamicModule {
    return {
      module: OBSERVABILITY_BASE_MODULE,
      rootToken: TELEMETRY,
      imports: [...(options.imports ?? [])],
      providers: [
        {
          provide: TELEMETRY,
          inject: (options.inject ?? []) as readonly ProviderDependency[],
          useFactory: async (...deps: unknown[]) =>
            validateTelemetry(await options.useFactory(...(deps as ResolvedDependencies<D>))),
        },
      ],
      exports: [TELEMETRY],
    };
  }
}
