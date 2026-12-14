/**
 * 所有调度错误的公共基类。
 * 调用方应基于 `instanceof` 分支判断，不要解析错误消息文本。
 */
export class ScheduleError extends Error {
  constructor(message: string, options?: ErrorOptions) {
    super(message, options);
    this.name = new.target.name;
  }
}

/** 调度模块配置或操作选项非法时抛出。 */
export class ScheduleConfigurationError extends ScheduleError {
  constructor(message: string, options?: ErrorOptions) {
    super(message, options);
  }
}

/** 调度定义、Cron 表达式、时区或被发现的 Provider 方法非法时抛出。 */
export class ScheduleDefinitionError extends ScheduleError {
  constructor(message: string, options?: ErrorOptions) {
    super(message, options);
  }
}

/** 两个调度条目使用相同 ID 注册时抛出。 */
export class DuplicateScheduleError extends ScheduleError {
  constructor(readonly id: string) {
    super(`Schedule "${id}" is already registered.`);
  }
}

/** 已注册调度数量达到 `maxSchedules` 上限时抛出。 */
export class ScheduleLimitError extends ScheduleError {
  constructor(readonly limit: number) {
    super(`Schedule limit of ${limit} entries has been reached.`);
  }
}

/** 请求操作的调度 ID 不存在时抛出。 */
export class ScheduleNotFoundError extends ScheduleError {
  constructor(readonly id: string) {
    super(`Schedule "${id}" does not exist.`);
  }
}

/** 一次性任务已经开始执行或进入终态，无法再次触发时抛出。 */
export class ScheduleFinishedError extends ScheduleError {
  constructor(readonly id: string) {
    super(`Schedule "${id}" has already finished; register a new one to run it again.`);
  }
}

/** 调度器处于停止中、已停止或已释放状态时调用受限操作抛出。 */
export class ScheduleStoppedError extends ScheduleError {
  constructor(message = "The scheduler is stopping or stopped.") {
    super(message);
  }
}

/** 单次执行超过配置超时时间时作为 `AbortSignal.reason` 传入的错误。 */
export class ScheduleTimeoutError extends ScheduleError {
  constructor(
    readonly id: string,
    readonly timeout: number,
  ) {
    super(`Schedule "${id}" timed out after ${timeout}ms.`);
  }
}
