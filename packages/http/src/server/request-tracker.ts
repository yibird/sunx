/** 可被 drain 超时中止的请求上下文；只要求 abort，不持有额外的 Promise。 */
export interface TrackedRequest {
  abort(reason?: unknown): void;
}

/** 共享粗粒度超时轮中的单条在途请求截止记录。 */
interface CoarseTimeoutEntry {
  readonly deadline: number;
  readonly onTimeout: () => void;
}

/** 粗粒度超时扫描阈值（毫秒）：低于该值使用精确 `setTimeout`，大于等于该值复用共享轮询器。 */
const COARSE_TIMEOUT_THRESHOLD_MS = 1_000;
/** 共享粗粒度超时扫描周期（毫秒）。 */
const COARSE_TIMEOUT_TICK_MS = 250;

/**
 * 跟踪在途异步 HTTP 请求并托管请求级超时；SSE/WebSocket 作为长连接单独跟踪，同步快路径不进入此集合。
 * 正常请求只做 Set 增删，等待句柄仅在 drain 需要时创建；`>= 1000ms` 超时复用单一 `.unref()` 定时器。
 */
export class RequestTracker<T extends TrackedRequest = TrackedRequest> {
  readonly #active = new Set<T>();
  readonly #timeouts = new Set<CoarseTimeoutEntry>();
  #timeoutTicker: ReturnType<typeof setInterval> | undefined;
  #idlePromise: Promise<void> | undefined;
  #idleResolve: (() => void) | undefined;
  draining = false;

  get size(): number {
    return this.#active.size;
  }

  /**
   * 登记在途请求；若服务器已进入排空状态则默认拒绝并返回 `false`。
   * 传 `allowDuringDrain = true` 时（例如 K8s liveness 探针豁免）允许在排空期继续登记。
   */
  begin(request: T, allowDuringDrain = false): boolean {
    if (this.draining && !allowDuringDrain) return false;
    this.#active.add(request);
    return true;
  }

  /** 幂等移除已结束的请求；当在途数量归零时唤醒等待空闲的关闭流程。 */
  finish(request: T): void {
    if (!this.#active.delete(request)) return;
    if (this.#active.size === 0) this.#resolveIdle();
  }

  /**
   * 调度一次请求超时回调并返回幂等取消函数：
   * - `timeoutMs < 1000` 使用精确 `setTimeout`（保证亚秒级超时与测试精度）；
   * - `timeoutMs >= 1000` 登记到共享超时集合，由单一 `.unref()` 250ms 定时器批量扫描，避免每请求创建/销毁定时器。
   */
  scheduleTimeout(timeoutMs: number, onTimeout: () => void): () => void {
    if (timeoutMs < COARSE_TIMEOUT_THRESHOLD_MS) {
      let active = true;
      const timer = setTimeout(() => {
        if (!active) return;
        active = false;
        onTimeout();
      }, timeoutMs);
      timer.unref?.();
      return () => {
        if (!active) return;
        active = false;
        clearTimeout(timer);
      };
    }

    const entry: CoarseTimeoutEntry = {
      deadline: Date.now() + timeoutMs,
      onTimeout,
    };
    this.#timeouts.add(entry);
    this.#ensureTimeoutTicker();
    return () => {
      if (!this.#timeouts.delete(entry)) return;
      if (this.#timeouts.size === 0) this.#stopTimeoutTicker();
    };
  }

  /** 遍历在途请求快照；force dispose 时复用这份集合，避免额外的上下文 Set。 */
  active(): readonly T[] {
    return [...this.#active];
  }

  /** 等待所有在途请求归零；复用同一 Promise 以支持并发等待者。 */
  waitForIdle(): Promise<void> {
    if (this.#active.size === 0) return Promise.resolve();
    return (this.#idlePromise ??= new Promise((resolve) => {
      this.#idleResolve = resolve;
    }));
  }

  /** 向所有仍在途的请求发送取消信号（用于关闭超时后的强制收敛）。 */
  abortAll(reason?: unknown): void {
    for (const request of this.#active) request.abort(reason);
  }

  /** 清空活跃集合与超时轮，并立即唤醒空闲等待者。 */
  clear(): void {
    this.#active.clear();
    this.#timeouts.clear();
    this.#stopTimeoutTicker();
    this.#resolveIdle();
  }

  #ensureTimeoutTicker(): void {
    if (this.#timeoutTicker !== undefined) return;
    this.#timeoutTicker = setInterval(() => {
      if (this.#timeouts.size === 0) {
        this.#stopTimeoutTicker();
        return;
      }
      const now = Date.now();
      for (const entry of this.#timeouts) {
        if (entry.deadline <= now) {
          this.#timeouts.delete(entry);
          entry.onTimeout();
        }
      }
      if (this.#timeouts.size === 0) this.#stopTimeoutTicker();
    }, COARSE_TIMEOUT_TICK_MS);
    this.#timeoutTicker.unref?.();
  }

  #stopTimeoutTicker(): void {
    if (this.#timeoutTicker === undefined) return;
    clearInterval(this.#timeoutTicker);
    this.#timeoutTicker = undefined;
  }

  #resolveIdle(): void {
    const resolve = this.#idleResolve;
    this.#idleResolve = undefined;
    this.#idlePromise = undefined;
    resolve?.();
  }
}
