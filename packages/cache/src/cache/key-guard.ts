import { AsyncLocalStorage } from "node:async_hooks";
import type { Singleflight } from "../singleflight.ts";
import type { KeyToken } from "./utils.ts";

interface ResourceCallback {
  readonly guard: CacheKeyGuard;
  readonly parent: ResourceCallback | undefined;
  active: boolean;
}

const resourceCallbacks = new AsyncLocalStorage<ResourceCallback>();

/**
 * 物理 Key 与 namespace 级代际并发守卫（Epoch / Token 状态机）。
 *
 * - `#keyReaders` 记录每个物理 Key 当前有多少在途读/回源，仅在计数 > 0 时按需维护 `#keyEpochs`，
 *   释放最后一个读者时自动删除，避免历史 Key 常驻内存；
 * - `#keyMutations` 与 `#namespaceMutations` 记录在途变更计数，变更开始与结束均递增代际并按需摘除
 *   `Singleflight` 中的旧飞行任务，保证变更前启动的回填/回源绝不会在变更后覆盖新值。
 */
export class CacheKeyGuard {
  readonly #singleflight: Singleflight | undefined;
  readonly #keyEpochs = new Map<string, number>();
  readonly #keyReaders = new Map<string, number>();
  readonly #keyMutations = new Map<string, number>();
  #namespaceEpoch = 0;
  #namespaceMutations = 0;
  #mutationSeq = 0;
  #pendingMutations = 0;
  #mutationDrain: PromiseWithResolvers<void> | undefined;

  constructor(
    singleflight: Singleflight | undefined,
    private readonly trackCallbacks: boolean,
  ) {
    this.#singleflight = singleflight;
  }

  runResourceCallback<T>(operation: () => Promise<T>): Promise<T> {
    const frame = { guard: this, parent: resourceCallbacks.getStore(), active: true };
    return resourceCallbacks.run(frame, async () => {
      try {
        return await operation();
      } finally {
        frame.active = false;
      }
    });
  }

  isInResourceCallback(): boolean {
    for (let frame = resourceCallbacks.getStore(); frame; frame = frame.parent) {
      if (frame.active && frame.guard === this) return true;
    }
    return false;
  }

  drainMutations(): Promise<void> {
    if (this.#pendingMutations === 0) return Promise.resolve();
    return (this.#mutationDrain ??= Promise.withResolvers<void>()).promise;
  }

  #finishMutation(): void {
    if (--this.#pendingMutations === 0) {
      this.#mutationDrain?.resolve();
      this.#mutationDrain = undefined;
    }
  }

  /** 单调变更序号（任意写/删/失效/关闭开始与结束时递增），供 `getOrSet` L1 快路径低开销并发检测。 */
  get mutationSeq(): number {
    return this.#mutationSeq;
  }

  /** 检查自 `preCheckSeq` 以来是否无任何变更、且当前无 namespace 或指定 Key 的在途变更。 */
  isCleanFor(key: string, preCheckSeq: number): boolean {
    return (
      this.#mutationSeq === preCheckSeq &&
      this.#namespaceMutations === 0 &&
      (this.#keyMutations.get(key) ?? 0) === 0
    );
  }

  /** 捕获物理 Key 与当前 namespace 的代际快照，并递增该 Key 的在途读者计数。 */
  capture(key: string): KeyToken {
    this.#keyReaders.set(key, (this.#keyReaders.get(key) ?? 0) + 1);
    return {
      key,
      version: this.#keyEpochs.get(key) ?? 0,
      namespaceVersion: this.#namespaceEpoch,
    };
  }

  /** 释放代际令牌；当该 Key 最后一个在途读者离开时清理对应 Map 条目，防止内存随历史 Key 增长。 */
  release(token: KeyToken): void {
    const readers = this.#keyReaders.get(token.key) ?? 0;
    if (readers <= 1) {
      this.#keyReaders.delete(token.key);
      this.#keyEpochs.delete(token.key);
    } else {
      this.#keyReaders.set(token.key, readers - 1);
    }
  }

  /** 仅在存在在途读取/回源时递增物理 Key 代际。 */
  bumpKey(key: string): void {
    if ((this.#keyReaders.get(key) ?? 0) === 0) return;
    this.#keyEpochs.set(key, (this.#keyEpochs.get(key) ?? 0) + 1);
  }

  /** 递增 namespace 级代际与变更序号，使当前 namespace 下所有在途令牌立即失效。 */
  bumpNamespaceForClose(): void {
    this.#mutationSeq++;
    this.#namespaceEpoch++;
    this.#singleflight?.clear();
  }

  /** 校验令牌是否仍新鲜：要求无在途变更且 Key 级与 namespace 级代际均未前进。 */
  isFresh(token: KeyToken): boolean {
    if (this.#namespaceMutations > 0) return false;
    if ((this.#keyMutations.get(token.key) ?? 0) > 0) return false;
    return (
      token.namespaceVersion === this.#namespaceEpoch &&
      (this.#keyEpochs.get(token.key) ?? 0) === token.version
    );
  }

  /**
   * 单 Key 变更保护包裹：
   * - 进入前递增代际、增加在途变更计数，并按需从 Singleflight 摘除旧任务；
   * - 退出时（无论成败）再次递增代际并摘除变更期间可能新建的旧回源任务，防止中间态读结果回写污染缓存。
   */
  async withKeyMutation<T>(
    key: string,
    operation: () => Promise<T>,
    forgetSingleflight = true,
  ): Promise<T> {
    this.#mutationSeq++;
    this.bumpKey(key);
    if (forgetSingleflight) this.#singleflight?.forget(key);
    this.#keyMutations.set(key, (this.#keyMutations.get(key) ?? 0) + 1);
    this.#pendingMutations++;
    try {
      return await (this.trackCallbacks ? this.runResourceCallback(operation) : operation());
    } finally {
      this.#finishMutation();
      this.#mutationSeq++;
      this.bumpKey(key);
      if (forgetSingleflight) this.#singleflight?.forget(key);
      const remaining = (this.#keyMutations.get(key) ?? 1) - 1;
      if (remaining > 0) this.#keyMutations.set(key, remaining);
      else this.#keyMutations.delete(key);
    }
  }

  /** 批量 Key 变更保护包裹（用于 `mset`、`mdel` 以及收到批量失效通知时）。 */
  async withKeyMutations<T>(keys: readonly string[], operation: () => Promise<T>): Promise<T> {
    this.#mutationSeq++;
    for (const key of keys) {
      this.bumpKey(key);
      this.#singleflight?.forget(key);
      this.#keyMutations.set(key, (this.#keyMutations.get(key) ?? 0) + 1);
    }
    this.#pendingMutations++;
    try {
      return await (this.trackCallbacks ? this.runResourceCallback(operation) : operation());
    } finally {
      this.#finishMutation();
      this.#mutationSeq++;
      for (const key of keys) {
        this.bumpKey(key);
        this.#singleflight?.forget(key);
        const remaining = (this.#keyMutations.get(key) ?? 1) - 1;
        if (remaining > 0) this.#keyMutations.set(key, remaining);
        else this.#keyMutations.delete(key);
      }
    }
  }

  /** namespace 级变更保护包裹（用于 `delByPattern`、`clear`、模式失效通知及断线重连清 L1）。 */
  async withNamespaceMutation<T>(operation: () => Promise<T>): Promise<T> {
    this.#mutationSeq++;
    this.#namespaceEpoch++;
    this.#singleflight?.clear();
    this.#namespaceMutations++;
    this.#pendingMutations++;
    try {
      return await (this.trackCallbacks ? this.runResourceCallback(operation) : operation());
    } finally {
      this.#finishMutation();
      this.#mutationSeq++;
      this.#namespaceEpoch++;
      this.#singleflight?.clear();
      this.#namespaceMutations--;
    }
  }
}
