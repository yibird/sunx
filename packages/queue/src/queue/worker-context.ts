import type {
  QueueBackoffOptions,
  QueueClock,
  QueueDriver,
  QueueInterceptor,
  QueueSerializer,
} from "../contracts.ts";
import type { QueueTelemetry } from "./observability.ts";
import type { ActiveJobExecution } from "./types.ts";

export interface JobDeliveryContext {
  readonly clock: QueueClock;
  readonly serializer: QueueSerializer;
  readonly driver: QueueDriver;
  readonly defaults: {
    readonly maxAttempts: number;
    readonly backoff: QueueBackoffOptions;
    readonly timeout?: number;
  };
  readonly executionInterceptors: readonly QueueInterceptor[];
  readonly inFlight: Set<ActiveJobExecution>;
  readonly shutdownSignal: AbortSignal;
  readonly telemetry: QueueTelemetry;
}
