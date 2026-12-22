import type { NormalizedScheduleDefinition } from "./types.ts";
import { ScheduleDefinitionError } from "./errors.ts";
import { MAX_TIMER_DELAY } from "./options/types.ts";

/** 底层定时器句柄的最小接口（兼容 Bun / Node 定时器与测试替身）。 */
export interface ClockTimer {
  unref?(): unknown;
}

/** 调度器与引擎共享的时钟抽象，便于单测注入确定性虚拟时钟。 */
export interface Clock {
  /** 返回当前墙上时间（epoch 毫秒）。 */
  now(): number;
  /** 返回单调递增时间戳（毫秒），用于计算不受系统校时影响的执行耗时。 */
  monotonicNow(): number;
  setTimeout(callback: () => void, milliseconds: number): ClockTimer;
  clearTimeout(timer: ClockTimer): void;
  setInterval(callback: () => void, milliseconds: number): ClockTimer;
  clearInterval(timer: ClockTimer): void;
}

type NativeTimer = ReturnType<typeof setTimeout>;

/** 基于 Bun 原生时钟与定时器的默认 `Clock` 实现。 */
export class SystemClock implements Clock {
  now(): number {
    return Date.now();
  }

  monotonicNow(): number {
    return Bun.nanoseconds() / 1_000_000;
  }

  setTimeout(callback: () => void, milliseconds: number): ClockTimer {
    return setTimeout(callback, milliseconds);
  }

  clearTimeout(timer: ClockTimer): void {
    clearTimeout(timer as NativeTimer);
  }

  setInterval(callback: () => void, milliseconds: number): ClockTimer {
    return setInterval(callback, milliseconds);
  }

  clearInterval(timer: ClockTimer): void {
    clearInterval(timer as NativeTimer);
  }
}

/** 全局复用的系统时钟实例。 */
export const systemClock = new SystemClock();

/** 单条已装载调度的取消与下次触发时间查询句柄。 */
export interface EngineHandle {
  /** 取消底层 Cron/Timer 句柄；幂等。 */
  cancel(): void;
  /** 最佳努力估算的下一次触发时间（epoch 毫秒）；取消或一次性触发后为 `undefined`。 */
  nextRunAt(): number | undefined;
}

/** 触发引擎抽象：仅负责“何时回调”，所有并发、重叠、超时策略统一由 `Scheduler` 管理。 */
export interface ScheduleEngine {
  arm(
    definition: NormalizedScheduleDefinition,
    onTick: (scheduledAt: number) => void,
  ): EngineHandle;
}

/** 原生 `Bun.cron` 作业句柄的最小接口。 */
export interface CronJobLike {
  stop(): unknown;
  unref?(): unknown;
}

/** 收窄后的 `Bun.cron` 调用面，便于单元测试替换而不必真实等待分钟级时钟。 */
export interface CronApi {
  schedule(expression: string, handler: () => void, options: { tz: string }): CronJobLike;
  parse(expression: string, date: Date, options: { tz: string }): Date | null;
}

/** 默认的 Bun 原生 Cron 适配器。 */
export const bunCronApi: CronApi = {
  schedule(expression, handler, options) {
    return Bun.cron(expression, handler, options);
  },
  parse(expression, date, options) {
    return Bun.cron.parse(expression, date, options);
  },
};

/** 计算严格晚于 `from` 的下一次 Cron 触发时间；表达式非法或无未来触发时抛出 `ScheduleDefinitionError`。 */
function requireNextCronAt(
  api: CronApi,
  id: string,
  expression: string,
  timezone: string,
  from: number,
): number {
  let next: Date | null;
  try {
    next = api.parse(expression, new Date(from), { tz: timezone });
  } catch (cause) {
    throw new ScheduleDefinitionError(`Schedule "${id}": invalid cron expression or time zone.`, {
      cause,
    });
  }
  if (next === null || !(next.getTime() > from)) {
    throw new ScheduleDefinitionError(
      `Schedule "${id}": cron expression has no future occurrence.`,
    );
  }
  return next.getTime();
}

/** 对句柄执行 `unref()`；若 `unref()` 抛错则立即停止/清理刚创建的底层句柄，避免句柄泄漏。 */
function unrefOrCleanup(handle: { unref?(): unknown }, cleanup: () => void): void {
  try {
    handle.unref?.();
  } catch (cause) {
    try {
      cleanup();
    } catch {
      // 清理句柄失败时不掩盖原始 unref 异常
    }
    throw cause;
  }
}

/** 基于 `Bun.cron` 与 Bun 定时器的默认触发引擎。所有重叠、并发与超时控制均由 `Scheduler` 负责。 */
export class BunScheduleEngine implements ScheduleEngine {
  readonly #clock: Clock;
  readonly #keepAlive: boolean;
  readonly #cron: CronApi;

  constructor(clock: Clock = systemClock, keepAlive = true, cron: CronApi = bunCronApi) {
    this.#clock = clock;
    this.#keepAlive = keepAlive;
    this.#cron = cron;
  }

  arm(
    definition: NormalizedScheduleDefinition,
    onTick: (scheduledAt: number) => void,
  ): EngineHandle {
    switch (definition.kind) {
      case "cron":
        return this.#armCron(definition, onTick);
      case "interval":
        return this.#armInterval(definition, onTick);
      case "once":
        return this.#armOnce(definition, onTick);
    }
  }

  #armCron(
    definition: Extract<NormalizedScheduleDefinition, { kind: "cron" }>,
    onTick: (scheduledAt: number) => void,
  ): EngineHandle {
    let nextAt: number | undefined = requireNextCronAt(
      this.#cron,
      definition.id,
      definition.expression,
      definition.timezone,
      this.#clock.now(),
    );
    let cancelled = false;

    let job: CronJobLike;
    try {
      job = this.#cron.schedule(
        definition.expression,
        () => {
          if (cancelled) return;
          const now = this.#clock.now();
          const scheduledAt = nextAt ?? now;
          // 以 max(now, scheduledAt) 为基准计算下一次触发，防止底层定时器提前数毫秒抖动时重复算出当前这一轮。
          const nextBase = Math.max(now, scheduledAt);
          try {
            nextAt = requireNextCronAt(
              this.#cron,
              definition.id,
              definition.expression,
              definition.timezone,
              nextBase,
            );
          } catch {
            nextAt = undefined;
          }
          onTick(scheduledAt);
        },
        { tz: definition.timezone },
      );
    } catch (cause) {
      throw cause instanceof ScheduleDefinitionError
        ? cause
        : new ScheduleDefinitionError(`Schedule "${definition.id}": unable to arm cron job.`, {
            cause,
          });
    }
    if (!this.#keepAlive) unrefOrCleanup(job, () => job.stop());

    return {
      nextRunAt: () => nextAt,
      cancel() {
        if (cancelled) return;
        cancelled = true;
        nextAt = undefined;
        job.stop();
      },
    };
  }

  #armInterval(
    definition: Extract<NormalizedScheduleDefinition, { kind: "interval" }>,
    onTick: (scheduledAt: number) => void,
  ): EngineHandle {
    const clock = this.#clock;
    let nextAt: number | undefined = clock.now() + definition.milliseconds;
    let cancelled = false;
    const timer = clock.setInterval(() => {
      if (cancelled) return;
      const now = clock.now();
      nextAt = now + definition.milliseconds;
      onTick(now);
    }, definition.milliseconds);
    if (!this.#keepAlive) unrefOrCleanup(timer, () => clock.clearInterval(timer));

    return {
      nextRunAt: () => nextAt,
      cancel() {
        if (cancelled) return;
        cancelled = true;
        nextAt = undefined;
        clock.clearInterval(timer);
      },
    };
  }

  #armOnce(
    definition: Extract<NormalizedScheduleDefinition, { kind: "once" }>,
    onTick: (scheduledAt: number) => void,
  ): EngineHandle {
    const clock = this.#clock;
    let nextAt: number | undefined = clock.now() + definition.delay;
    let finished = false;
    const timer = clock.setTimeout(() => {
      if (finished) return;
      const scheduledAt = nextAt ?? clock.now();
      finished = true;
      nextAt = undefined;
      onTick(scheduledAt);
    }, definition.delay);
    if (!this.#keepAlive) unrefOrCleanup(timer, () => clock.clearTimeout(timer));

    return {
      nextRunAt: () => nextAt,
      cancel() {
        if (finished) return;
        finished = true;
        nextAt = undefined;
        clock.clearTimeout(timer);
      },
    };
  }
}

export { MAX_TIMER_DELAY };
