interface WindowBucket {
  slot: number;
  total: number;
  failed: number;
  slow: number;
}

/** 按时间桶统计当前滑动窗口内的调用结果。 */
export class CircuitWindow {
  readonly #bucketMs: number;
  readonly #buckets: WindowBucket[];

  constructor(windowMs: number, bucketCount: number) {
    this.#bucketMs = Math.max(1, windowMs / bucketCount);
    this.#buckets = Array.from({ length: bucketCount }, () => ({
      slot: -1,
      total: 0,
      failed: 0,
      slow: 0,
    }));
  }

  record(now: number, failed: boolean, slow: boolean): void {
    const slot = Math.floor(now / this.#bucketMs);
    const index = ((slot % this.#buckets.length) + this.#buckets.length) % this.#buckets.length;
    const bucket = this.#buckets[index]!;
    if (bucket.slot !== slot) {
      bucket.slot = slot;
      bucket.total = 0;
      bucket.failed = 0;
      bucket.slow = 0;
    }
    bucket.total += 1;
    if (failed) bucket.failed += 1;
    if (slow) bucket.slow += 1;
  }

  aggregate(now: number): { total: number; failed: number; slow: number } {
    const nowSlot = Math.floor(now / this.#bucketMs);
    const oldestValidSlot = nowSlot - this.#buckets.length + 1;
    let total = 0;
    let failed = 0;
    let slow = 0;
    for (const bucket of this.#buckets) {
      if (bucket.slot >= oldestValidSlot && bucket.slot <= nowSlot) {
        total += bucket.total;
        failed += bucket.failed;
        slow += bucket.slow;
      }
    }
    return { total, failed, slow };
  }

  clear(): void {
    for (const bucket of this.#buckets) {
      bucket.slot = -1;
      bucket.total = 0;
      bucket.failed = 0;
      bucket.slow = 0;
    }
  }
}
