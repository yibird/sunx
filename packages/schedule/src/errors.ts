/**
 * 稳定错误码常量。发布后不重命名、不复用；`SXS4xxx` 编号段归属 `@sunx/schedule`。
 * 调用方应基于 `code` 或 `instanceof` 分支判断，不要解析错误消息文本。
 */
export const SCHEDULE_ERROR_CODES = Object.freeze({
  Schedule: "SXS4000",
  Configuration: "SXS4001",
  Definition: "SXS4002",
  Duplicate: "SXS4003",
  Limit: "SXS4004",
  NotFound: "SXS4005",
  Finished: "SXS4006",
  Stopped: "SXS4007",
  Timeout: "SXS4008",
} as const);

/** `@sunx/schedule` 全部稳定错误码联合类型。 */
export type ScheduleErrorCode = (typeof SCHEDULE_ERROR_CODES)[keyof typeof SCHEDULE_ERROR_CODES];

/** 所有调度错误的公共基类。 */
export class ScheduleError extends Error {
  readonly code: ScheduleErrorCode = SCHEDULE_ERROR_CODES.Schedule;

  constructor(message: string, options?: ErrorOptions) {
    super(message, options);
    this.name = new.target.name;
  }
}

/** 调度模块配置或操作选项非法时抛出（错误码 `SXS4001`）。 */
export class ScheduleConfigurationError extends ScheduleError {
  override readonly code: ScheduleErrorCode = SCHEDULE_ERROR_CODES.Configuration;

  constructor(message: string, options?: ErrorOptions) {
    super(message, options);
  }
}

/** 调度定义、Cron 表达式、时区或被发现的 Provider 方法非法时抛出（错误码 `SXS4002`）。 */
export class ScheduleDefinitionError extends ScheduleError {
  override readonly code: ScheduleErrorCode = SCHEDULE_ERROR_CODES.Definition;

  constructor(message: string, options?: ErrorOptions) {
    super(message, options);
  }
}

/** 两个调度条目使用相同 ID 注册时抛出（错误码 `SXS4003`）。 */
export class DuplicateScheduleError extends ScheduleError {
  override readonly code: ScheduleErrorCode = SCHEDULE_ERROR_CODES.Duplicate;

  constructor(readonly id: string) {
    super(`Schedule "${id}" is already registered.`);
  }
}

/** 已注册调度数量达到 `maxSchedules` 上限时抛出（错误码 `SXS4004`）。 */
export class ScheduleLimitError extends ScheduleError {
  override readonly code: ScheduleErrorCode = SCHEDULE_ERROR_CODES.Limit;

  constructor(readonly limit: number) {
    super(`Schedule limit of ${limit} entries has been reached.`);
  }
}

/** 请求操作的调度 ID 不存在时抛出（错误码 `SXS4005`）。 */
export class ScheduleNotFoundError extends ScheduleError {
  override readonly code: ScheduleErrorCode = SCHEDULE_ERROR_CODES.NotFound;

  constructor(readonly id: string) {
    super(`Schedule "${id}" does not exist.`);
  }
}

/** 一次性任务已经开始执行或进入终态，无法再次触发时抛出（错误码 `SXS4006`）。 */
export class ScheduleFinishedError extends ScheduleError {
  override readonly code: ScheduleErrorCode = SCHEDULE_ERROR_CODES.Finished;

  constructor(readonly id: string) {
    super(`Schedule "${id}" has already finished; register a new one to run it again.`);
  }
}

/** 调度器处于停止中、已停止或已释放状态时调用受限操作抛出（错误码 `SXS4007`）。 */
export class ScheduleStoppedError extends ScheduleError {
  override readonly code: ScheduleErrorCode = SCHEDULE_ERROR_CODES.Stopped;

  constructor(message = "The scheduler is stopping or stopped.") {
    super(message);
  }
}

/** 单次执行超过配置超时时间时作为 `AbortSignal.reason` 传入的错误（错误码 `SXS4008`）。 */
export class ScheduleTimeoutError extends ScheduleError {
  override readonly code: ScheduleErrorCode = SCHEDULE_ERROR_CODES.Timeout;

  constructor(
    readonly id: string,
    readonly timeout: number,
  ) {
    super(`Schedule "${id}" timed out after ${timeout}ms.`);
  }
}
