/** 可被 drain 超时中止的请求上下文；只要求 abort，不持有额外的 Promise。 */
export interface TrackedRequest {
  abort(reason?: unknown): void;
}

/** 共享粗粒度超时轮中的槽位；取消后进入空闲链表复用，稳态不产生新对象。 */
interface CoarseTimeoutEntry {
  /** 绝对截止时间，仅在 tick 命中时做保险校验，保证不会提前超时。 */
  deadline: number;
  /** 当前有效登记的 tick 编号；`-1` 表示未登记（已取消或已触发）。 */
  epoch: number;
  onTimeout: (() => void) | undefined;
  /** 空闲链表指针。 */
  free: CoarseTimeoutEntry | undefined;
}

/** 粗粒度超时扫描阈值（毫秒）：低于该值使用精确 `setTimeout`，大于等于该值复用共享轮询器。 */
const COARSE_TIMEOUT_THRESHOLD_MS = 1_000;
/** 共享粗粒度超时扫描周期（毫秒）。 */
const COARSE_TIMEOUT_TICK_MS = 250;
/** 空闲槽位上限：峰值并发后池会回落到该水位，避免长期占用内存。 */
const MAX_FREE_ENTRIES = 4_096;
/** 超时轮空闲多少 tick 后才停止；避免连续请求反复创建/销毁 interval。 */
const IDLE_TICKS_BEFORE_STOP = 4;

/**
 * 跟踪在途异步 HTTP 请求并托管请求级超时；SSE/WebSocket 作为长连接单独跟踪，同步快路径不进入此集合。
 * 正常请求只做 Set 增删，等待句柄仅在 drain 需要时创建；`>= 1000ms` 超时复用单一 `.unref()` 定时器。
 */
export class RequestTracker<T extends TrackedRequest = TrackedRequest> {
  readonly #active = new Set<T>();
  /** 按绝对 tick 编号分桶，tick 只扫描当前桶，不再遍历全部在途超时登记。 */
  readonly #buckets = new Map<number, CoarseTimeoutEntry[]>();
  #free: CoarseTimeoutEntry | undefined;
  #freeSize = 0;
  #pendingTimeouts = 0;
  #idleTicks = 0;
  /** 下一次 tick 的编号与上一次 tick 的时间戳（用于把 deadline 映射到桶）。 */
  #epoch = 0;
  #tickNow = 0;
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
   * - `timeoutMs >= 1000` 登记到共享超时轮，由单一 `.unref()` 250ms 定时器按桶批量扫描。
   *
   * 超时轮使用可复用槽位：登记/取消都是常数级字段写入与一次桶数组 push，
   * 不构造每请求对象、不执行 Set 增删与 deadline 全表扫描；deadline 仍以真实时钟为准。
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

    this.#ensureTimeoutTicker();
    const deadline = Date.now() + timeoutMs;
    const entry = this.#takeEntry();
    entry.deadline = deadline;
    entry.onTimeout = onTimeout;
    this.#pendingTimeouts++;
    // tick k（编号 #epoch + k - 1）约在 #tickNow + k * TICK 触发；
    // 取第一个不早于 deadline 的桶，触发时机与原先的 250ms 扫描语义一致。
    const ticks = Math.max(1, Math.ceil((deadline - this.#tickNow) / COARSE_TIMEOUT_TICK_MS));
    this.#place(entry, this.#epoch + ticks - 1);

    // 槽位可能被复用；用回调引用作 token，避免旧的取消函数误取消新登记。
    const token = onTimeout;
    return () => {
      if (entry.onTimeout !== token) return;
      entry.onTimeout = undefined;
      entry.epoch = -1;
      this.#pendingTimeouts--;
      this.#release(entry);
      // 不在此立即停 ticker：连续请求让共享轮保持存活，避免每请求重建 interval。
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
    this.#buckets.clear();
    this.#free = undefined;
    this.#freeSize = 0;
    this.#pendingTimeouts = 0;
    this.#idleTicks = 0;
    this.#stopTimeoutTicker();
    this.#resolveIdle();
  }

  #takeEntry(): CoarseTimeoutEntry {
    const entry = this.#free;
    if (entry) {
      this.#free = entry.free;
      this.#freeSize--;
      entry.free = undefined;
      return entry;
    }
    return { deadline: 0, epoch: -1, onTimeout: undefined, free: undefined };
  }

  #release(entry: CoarseTimeoutEntry): void {
    if (this.#freeSize >= MAX_FREE_ENTRIES) return;
    entry.free = this.#free;
    this.#free = entry;
    this.#freeSize++;
  }

  #place(entry: CoarseTimeoutEntry, epoch: number): void {
    entry.epoch = epoch;
    let bucket = this.#buckets.get(epoch);
    if (!bucket) this.#buckets.set(epoch, (bucket = []));
    bucket.push(entry);
  }

  /** deadline 落在未来的第几个 tick（相对当前 tick 相位），最小为下一次 tick。 */
  #epochForDeadline(deadline: number): number {
    const ticks = Math.max(1, Math.ceil((deadline - this.#tickNow) / COARSE_TIMEOUT_TICK_MS));
    return this.#epoch + ticks - 1;
  }

  #ensureTimeoutTicker(): void {
    this.#idleTicks = 0;
    if (this.#timeoutTicker !== undefined) return;
    this.#tickNow = Date.now();
    this.#timeoutTicker = setInterval(() => this.#onTick(), COARSE_TIMEOUT_TICK_MS);
    this.#timeoutTicker.unref?.();
  }

  #onTick(): void {
    const now = Date.now();
    this.#tickNow = now;
    const epoch = this.#epoch++;
    const bucket = this.#buckets.get(epoch);
    if (bucket) {
      this.#buckets.delete(epoch);
      let processed = 0;
      try {
        for (let i = 0; i < bucket.length; i++) {
          const entry = bucket[i]!;
          processed = i + 1;
          // 旧桶可能仍引用已取消并被复用的槽位；epoch 不匹配即为陈旧引用。
          if (entry.epoch !== epoch) continue;
          const callback = entry.onTimeout;
          if (callback === undefined) continue;
          if (entry.deadline > now) {
            // 定时器相位漂移时的保险重排，保证绝不提前触发。
            this.#place(entry, this.#epochForDeadline(entry.deadline));
            continue;
          }
          entry.epoch = -1;
          entry.onTimeout = undefined;
          this.#pendingTimeouts--;
          this.#release(entry);
          callback();
        }
      } finally {
        // 超时回调若抛错，剩余槽位仍须回到轮上，不能随本桶一起丢弃。
        for (let i = processed; i < bucket.length; i++) {
          const entry = bucket[i]!;
          if (entry.onTimeout !== undefined)
            this.#place(entry, this.#epochForDeadline(entry.deadline));
        }
      }
    }
    if (this.#pendingTimeouts !== 0) {
      this.#idleTicks = 0;
      return;
    }
    if (++this.#idleTicks >= IDLE_TICKS_BEFORE_STOP) this.#stopTimeoutTicker();
  }

  #stopTimeoutTicker(): void {
    if (this.#timeoutTicker !== undefined) {
      clearInterval(this.#timeoutTicker);
      this.#timeoutTicker = undefined;
    }
    // 登记数为 0 时桶里只剩已取消的槽位引用，清空避免无谓驻留。
    if (this.#pendingTimeouts === 0) this.#buckets.clear();
  }

  #resolveIdle(): void {
    const resolve = this.#idleResolve;
    this.#idleResolve = undefined;
    this.#idlePromise = undefined;
    resolve?.();
  }
}
