import type { ModuleInput } from "@sunxjs/core";
import type { QueueBackoffOptions, QueueInterceptor, QueueObserver } from "../contracts.ts";
import type { ProcessorOptions } from "./types.ts";

/** 默认任务并发度。 */
export const DEFAULT_CONCURRENCY = 1;
/** 默认最大尝试次数（仅执行 1 次，不自动重试）。 */
export const DEFAULT_MAX_ATTEMPTS = 1;
/** 默认关闭排空等待超时（毫秒）。 */
export const DEFAULT_SHUTDOWN_TIMEOUT = 10_000;
/** 默认固定退避（0ms 立即重试）。 */
export const DEFAULT_BACKOFF: QueueBackoffOptions = Object.freeze({
  type: "fixed",
  delayMs: 0,
});
/** 共享冻结空 Headers，避免高频无头入队与消费时重复分配。 */
export const EMPTY_HEADERS: Readonly<Record<string, string>> = Object.freeze({});
export const EMPTY_PROCESSOR_OPTIONS: ProcessorOptions = Object.freeze({});
export const DEFAULT_NORMALIZED_ENQUEUE_OPTIONS = Object.freeze({
  delayMs: 0,
  headers: EMPTY_HEADERS,
});
export const EMPTY_IMPORTS: readonly ModuleInput[] = Object.freeze([]);
export const EMPTY_OBSERVERS: readonly QueueObserver[] = Object.freeze([]);
export const EMPTY_INTERCEPTORS: readonly QueueInterceptor[] = Object.freeze([]);
