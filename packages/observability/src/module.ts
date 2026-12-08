import {
  createToken,
  defineModule,
  type AsyncModuleConfig,
  type DynamicModule,
  type ProviderDependency,
  type ResolvedDependencies,
} from "@sunx/core";
import type { Telemetry } from "./telemetry.ts";

/** `@sunx/core` 容器内共享的遥测适配器注入令牌。 */
export const TELEMETRY = createToken<Telemetry>("sunx:observability:telemetry");

/** `ObservabilityModule.forRootAsync()` 异步配置选项。 */
export type ObservabilityModuleAsyncOptions<D extends readonly ProviderDependency[] = readonly []> =
  AsyncModuleConfig<Telemetry, D>;

const OBSERVABILITY_BASE_MODULE = defineModule({ name: "ObservabilityModule" });

/**
 * 将 `Telemetry` 注册为 `@sunx/core` 动态模块并导出 `TELEMETRY` 令牌，
 * 便于业务模块通过 DI 统一共享 `composeTelemetry(otel, prometheus)` 实例。
 */
export class ObservabilityModule {
  static forRoot(telemetry: Telemetry): DynamicModule {
    return {
      module: OBSERVABILITY_BASE_MODULE,
      providers: [{ provide: TELEMETRY, useValue: telemetry }],
      exports: [TELEMETRY],
    };
  }

  static forRootAsync<const D extends readonly ProviderDependency[] = readonly []>(
    options: ObservabilityModuleAsyncOptions<D>,
  ): DynamicModule {
    return {
      module: OBSERVABILITY_BASE_MODULE,
      imports: [...(options.imports ?? [])],
      providers: [
        {
          provide: TELEMETRY,
          inject: (options.inject ?? []) as readonly ProviderDependency[],
          useFactory: async (...deps: unknown[]) =>
            await options.useFactory(...(deps as ResolvedDependencies<D>)),
        },
      ],
      exports: [TELEMETRY],
    };
  }
}
