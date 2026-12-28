import type { EventBus } from "@sunxjs/core";
import type { SCHEDULE_EVENTS as ScheduleEventsMap } from "@sunxjs/schedule";
import { createBoundedCache, tagTelemetrySource } from "./internal.ts";
import { safeTelemetry, type Telemetry, type TelemetryAttributes } from "./telemetry.ts";
import { isFiniteNumber, isNonEmptyString, isObject } from "@sunxjs/core/internal";

/** 与 `@sunxjs/schedule` 编译期对齐的稳定事件名常量，避免可选 peer 在运行期被静态引入。 */
const SCHEDULE_EVENTS = Object.freeze({
  ScheduleSkipped: "schedule.skipped",
  ScheduleSucceeded: "schedule.succeeded",
  ScheduleFailed: "schedule.failed",
  ScheduleTimedOut: "schedule.timedOut",
  SchedulerStarted: "scheduler.started",
  SchedulerStopping: "scheduler.stopping",
  SchedulerStopped: "scheduler.stopped",
} as const) satisfies Pick<
  typeof ScheduleEventsMap,
  | "ScheduleSkipped"
  | "ScheduleSucceeded"
  | "ScheduleFailed"
  | "ScheduleTimedOut"
  | "SchedulerStarted"
  | "SchedulerStopping"
  | "SchedulerStopped"
>;

const LIFECYCLE_ATTRS = Object.freeze({
  started: Object.freeze({ "scheduler.action": "started" }),
  stopping: Object.freeze({ "scheduler.action": "stopping" }),
  stopped: Object.freeze({ "scheduler.action": "stopped" }),
});

/** 将任意事件负载安全归一化为普通键值对象，避免缺失或非对象负载导致异常。 */
function payloadOf(value: unknown): Record<string, unknown> {
  return isObject(value) ? (value as Record<string, unknown>) : {};
}

/** 判断耗时数值是否为有效的非负有限毫秒数（过滤负数、`NaN` 与 `Infinity`）。 */
function isValidDuration(value: unknown): value is number {
  return isFiniteNumber(value) && value >= 0;
}

/** 从事件负载构建低基数调度属性；缺失或空字符串 `id` 统一降级为 `"<unknown>"`。 */
function scheduleAttributes(record: Record<string, unknown>, outcome: string): TelemetryAttributes {
  const id = isNonEmptyString(record.id) ? record.id : "<unknown>";
  if (outcome === "skipped" && isNonEmptyString(record.reason)) {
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
 * - `ScheduleTimedOut` 优先使用 `duration`，缺失时回退到 `timeout`，避免超时任务从耗时直方图丢失。
 */
export function scheduleTelemetry(events: EventBus, telemetry: Telemetry): () => void {
  const attrsCache = createBoundedCache<TelemetryAttributes>(512);

  const reportRun =
    (outcome: string) =>
    (payload: unknown): void => {
      // 每个事件只归一化一次负载，并在有界缓存中复用冻结元组以命中 PrometheusTelemetry WeakMap。
      const record = payloadOf(payload);
      const id = isNonEmptyString(record.id) ? record.id : "<unknown>";
      const reason =
        outcome === "skipped" && isNonEmptyString(record.reason) ? record.reason : undefined;
      const cacheKey = `${id}\0${outcome}\0${reason ?? ""}`;
      let attributes = attrsCache.get(cacheKey);
      if (attributes === undefined) {
        attributes = attrsCache.set(cacheKey, Object.freeze(scheduleAttributes(record, outcome)));
      }
      safeTelemetry(() => telemetry.counter?.("schedule.runs", 1, attributes));

      const duration =
        outcome === "timedOut" && record.duration === undefined ? record.timeout : record.duration;
      if (isValidDuration(duration)) {
        safeTelemetry(() => telemetry.histogram?.("schedule.run.duration", duration, attributes));
      }
    };

  const reportLifecycle = (action: keyof typeof LIFECYCLE_ATTRS) => (): void => {
    const attributes = LIFECYCLE_ATTRS[action];
    safeTelemetry(() => telemetry.counter?.("scheduler.lifecycle", 1, attributes));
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
  return tagTelemetrySource(() => {
    if (unsubscribed) return;
    unsubscribed = true;
    for (const unsubscribe of unsubscribers) unsubscribe();
  }, telemetry);
}
