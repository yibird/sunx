import type { EventBus } from "@sunxjs/core";
import { SCHEDULE_EVENTS } from "@sunxjs/schedule";
import { safeTelemetry, type Telemetry, type TelemetryAttributes } from "./telemetry.ts";

/** 将任意事件负载安全归一化为普通键值对象，避免缺失或非对象负载导致异常。 */
function payloadOf(value: unknown): Record<string, unknown> {
  return value !== null && typeof value === "object" ? (value as Record<string, unknown>) : {};
}

/** 判断耗时数值是否为有效的非负有限毫秒数（过滤负数、`NaN` 与 `Infinity`）。 */
function isValidDuration(value: unknown): value is number {
  return typeof value === "number" && Number.isFinite(value) && value >= 0;
}

/** 从事件负载构建低基数调度属性；缺失或空字符串 `id` 统一降级为 `"<unknown>"`。 */
function scheduleAttributes(record: Record<string, unknown>, outcome: string): TelemetryAttributes {
  const id = typeof record.id === "string" && record.id.length > 0 ? record.id : "<unknown>";
  if (outcome === "skipped" && typeof record.reason === "string" && record.reason.length > 0) {
    return {
      "schedule.id": id,
      "schedule.outcome": outcome,
      "schedule.skip.reason": record.reason,
    };
  }
  return {
    "schedule.id": id,
    "schedule.outcome": outcome,
  };
}

/**
 * 订阅 `@sunxjs/schedule` 通过 Core `EventBus` 发布的运行与生命周期事件并转发到 Metrics。
 * 返回的取消订阅函数幂等，可安全重复调用；应用关闭时 `EventBus` 也会自动清理订阅。
 *
 * - 指标：`schedule.runs`、`schedule.run.duration`（毫秒）、`scheduler.lifecycle`。
 * - 属性：`schedule.id`、`schedule.outcome`（`succeeded` / `failed` / `timedOut` / `skipped`）、
 *   `schedule.skip.reason`（仅 `skipped` 且负载含非空 `reason` 时附加）、
 *   `scheduler.action`（`started` / `stopping` / `stopped`）。
 * - `ScheduleTimedOut` 优先使用 `durationMs`，缺失时回退到 `timeout`，避免超时任务从耗时直方图丢失。
 */
export function scheduleTelemetry(events: EventBus, telemetry: Telemetry): () => void {
  const reportRun =
    (outcome: string) =>
    (payload: unknown): void => {
      // 每个事件只归一化一次负载，同时供属性与耗时提取复用。
      const record = payloadOf(payload);
      const attributes = scheduleAttributes(record, outcome);
      safeTelemetry(() => telemetry.counter?.("schedule.runs", 1, attributes));

      const duration =
        outcome === "timedOut" && record.durationMs === undefined
          ? record.timeout
          : record.durationMs;
      if (isValidDuration(duration)) {
        safeTelemetry(() => telemetry.histogram?.("schedule.run.duration", duration, attributes));
      }
    };

  const reportLifecycle = (action: string) => (): void => {
    safeTelemetry(() =>
      telemetry.counter?.("scheduler.lifecycle", 1, { "scheduler.action": action }),
    );
  };

  const unsubscribers = [
    events.on(SCHEDULE_EVENTS.ScheduleSucceeded, reportRun("succeeded")),
    events.on(SCHEDULE_EVENTS.ScheduleFailed, reportRun("failed")),
    events.on(SCHEDULE_EVENTS.ScheduleTimedOut, reportRun("timedOut")),
    events.on(SCHEDULE_EVENTS.ScheduleSkipped, reportRun("skipped")),
    events.on(SCHEDULE_EVENTS.SchedulerStarted, reportLifecycle("started")),
    events.on(SCHEDULE_EVENTS.SchedulerStopping, reportLifecycle("stopping")),
    events.on(SCHEDULE_EVENTS.SchedulerStopped, reportLifecycle("stopped")),
  ];

  let unsubscribed = false;
  return () => {
    if (unsubscribed) return;
    unsubscribed = true;
    for (const unsubscribe of unsubscribers) unsubscribe();
  };
}
