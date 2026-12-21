import type { RpcObserver } from "@sunxjs/rpc";
import { createBoundedCache, tagTelemetrySource } from "./internal.ts";
import {
  errorTypeOf,
  safeTelemetry,
  type Telemetry,
  type TelemetryAttributes,
} from "./telemetry.ts";

/** `rpcTelemetry()` 的可选配置项。 */
export interface RpcTelemetryOptions {
  /** 可选自定义系统标识（覆盖默认的 `observation.protocol`，如 `"sunx-rpc"`、`"connect"`、`"grpc-web"`）。 */
  readonly system?: string;
  /** 附加到所有 RPC 指标的低基数静态属性；内置 `rpc.*` 与 `error.type` 优先级更高。 */
  readonly attributes?: TelemetryAttributes;
}

function nonEmptyString(value: unknown): string | undefined {
  return typeof value === "string" && value.length > 0 ? value : undefined;
}

function isNonNegativeFinite(value: unknown): value is number {
  return typeof value === "number" && Number.isFinite(value) && value >= 0;
}

function isPositiveFinite(value: unknown): value is number {
  return typeof value === "number" && Number.isFinite(value) && value > 0;
}

/**
 * 将 `@sunxjs/rpc`（含 TypeScript RPC 与 `@sunxjs/rpc/connect`）的 `RpcObserver` 转发至 Metrics：
 * 遵循低基数原则，只记录过程名、协议、类型、标准协议状态码与异常类名，绝不记录业务请求参数或响应体；
 * 所有适配器同步异常与异步拒绝均由 `safeTelemetry()` 隔离。
 *
 * - 指标：
 *   - `rpc.server.calls`（Counter）：所有 RPC 调用/流均递增；
 *   - `rpc.server.errors`（Counter）：仅在 `outcome === "error"` 时递增；
 *   - `rpc.server.duration`（Histogram，毫秒）：记录非负有限耗时；
 *   - `rpc.server.stream.chunks`（Counter）：流式调用累计下发消息条数（仅正有限数）。
 * - 属性：`rpc.system`、`rpc.method`、`rpc.kind`、`rpc.outcome`，按需附加 `rpc.status_code`、`error.type` 与自定义静态属性。
 */
export function rpcTelemetry(telemetry: Telemetry, options: RpcTelemetryOptions = {}): RpcObserver {
  const configuredSystem = nonEmptyString(options.system);
  const base: TelemetryAttributes | undefined =
    options.attributes !== undefined ? Object.freeze({ ...options.attributes }) : undefined;
  const attrsCache = createBoundedCache<TelemetryAttributes>(512);

  return tagTelemetrySource(
    {
      onCall(observation): void {
        const system = configuredSystem ?? nonEmptyString(observation.protocol) ?? "sunx-rpc";
        const statusCode = nonEmptyString(observation.rpcCode);
        const errorType =
          observation.outcome === "error" ? errorTypeOf(observation.error) : undefined;

        const cacheKey = `${system}\0${observation.procedure}\0${observation.kind}\0${observation.outcome}\0${statusCode ?? ""}\0${errorType ?? ""}`;
        let attributes = attrsCache.get(cacheKey);
        if (attributes === undefined) {
          const builtIn: TelemetryAttributes = {
            "rpc.system": system,
            "rpc.method": observation.procedure,
            "rpc.kind": observation.kind,
            "rpc.outcome": observation.outcome,
            ...(statusCode === undefined ? {} : { "rpc.status_code": statusCode }),
            ...(errorType === undefined ? {} : { "error.type": errorType }),
          };
          attributes = attrsCache.set(
            cacheKey,
            Object.freeze(base === undefined ? builtIn : { ...base, ...builtIn }),
          );
        }

        safeTelemetry(() => telemetry.counter?.("rpc.server.calls", 1, attributes));

        if (observation.outcome === "error") {
          safeTelemetry(() => telemetry.counter?.("rpc.server.errors", 1, attributes));
        }

        if (isNonNegativeFinite(observation.durationMs)) {
          safeTelemetry(() =>
            telemetry.histogram?.("rpc.server.duration", observation.durationMs, attributes),
          );
        }

        if (isPositiveFinite(observation.chunks)) {
          safeTelemetry(() =>
            telemetry.counter?.("rpc.server.stream.chunks", observation.chunks!, attributes),
          );
        }
      },
    },
    telemetry,
  );
}
