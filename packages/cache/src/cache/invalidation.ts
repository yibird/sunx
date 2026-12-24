import type { Logger } from "@sunxjs/core";
import { isFunc, isObject, isString } from "@sunxjs/core/internal";
import type { CacheInvalidationMessage, CacheNotifier, CacheStore } from "../contracts.ts";
import { CacheNotifierError } from "../errors.ts";
import { isInvalidationMessage, MAX_INVALIDATION_KEYS } from "../invalidation.ts";
import { namespacePattern, physicalKey, physicalPattern } from "../key.ts";
import type { CacheKeyGuard } from "./key-guard.ts";

export interface InvalidationContext {
  readonly namespace: string;
  readonly origin: string;
  readonly maxKeyLength: number;
  readonly local: CacheStore | undefined;
  readonly notifier: CacheNotifier | undefined;
  readonly onNotifyError: "log" | "throw";
  readonly logger: Logger;
  readonly guard: CacheKeyGuard;
  isClosed(): boolean;
  queueLocal<T>(operation: () => Promise<T>): Promise<T>;
}

export type InvalidationChange =
  { readonly keys: readonly string[] } | { readonly pattern: string } | { readonly clear: true };

/** 发送单条失效消息；遵守 `failures.onNotifyError` 策略（`"log"` 或 `"throw"`）。 */
export async function publishInvalidation(
  ctx: InvalidationContext,
  change: InvalidationChange,
): Promise<void> {
  if (!ctx.notifier) return;
  const message: CacheInvalidationMessage = Object.freeze({
    version: 1 as const,
    id: crypto.randomUUID(),
    namespace: ctx.namespace,
    origin: ctx.origin,
    createdAt: Date.now(),
    ...change,
  });
  try {
    await ctx.notifier.publish(message);
  } catch (cause) {
    if (ctx.onNotifyError === "throw") throw new CacheNotifierError("publish", { cause });
    ctx.logger.error("Cache invalidation publish failed.", cause, {
      event: "cache.notifyPublishFailed",
    });
  }
}

/** 按 `MAX_INVALIDATION_KEYS` 自动分片广播批量 Key 失效消息，保证每条消息均符合协议上限。 */
export async function publishKeyInvalidations(
  ctx: InvalidationContext,
  keys: readonly string[],
): Promise<void> {
  if (!ctx.notifier || keys.length === 0) return;
  if (keys.length <= MAX_INVALIDATION_KEYS) {
    await publishInvalidation(ctx, { keys });
    return;
  }
  for (let offset = 0; offset < keys.length; offset += MAX_INVALIDATION_KEYS) {
    await publishInvalidation(ctx, { keys: keys.slice(offset, offset + MAX_INVALIDATION_KEYS) });
  }
}

async function clearLocalNamespace(ctx: InvalidationContext): Promise<void> {
  if (ctx.isClosed() || !ctx.local) return;
  const local = ctx.local;
  await ctx.queueLocal(async () => {
    if (ctx.isClosed()) return;
    if (ctx.namespace === "") await local.clear();
    else await local.delByPattern(namespacePattern(ctx.namespace));
  });
}

async function clearLocalSafely(ctx: InvalidationContext, reason: string): Promise<void> {
  if (ctx.isClosed() || !ctx.local) return;
  try {
    await ctx.guard.withNamespaceMutation(() => clearLocalNamespace(ctx));
  } catch (cause) {
    ctx.logger.error(`Cache failed to clear L1 after ${reason}.`, cause, {
      event: "cache.clearLocalFailed",
      reason,
    });
  }
}

/** 处理来自其他节点的失效通知：跳过异命名空间与自身消息；消息非法或处理失败时降级清空当前 L1 namespace。 */
export async function handleInvalidationMessage(
  ctx: InvalidationContext,
  value: unknown,
): Promise<void> {
  if (ctx.isClosed() || !ctx.local) return;
  const local = ctx.local;
  const namespace = isObject(value) && "namespace" in value ? value.namespace : undefined;
  if (isString(namespace) && namespace !== ctx.namespace) return;

  if (!isInvalidationMessage(value, ctx.maxKeyLength)) {
    ctx.logger.warn(
      "Cache received an invalid invalidation message; clearing the local namespace.",
      {
        event: "cache.invalidationMessageInvalid",
      },
    );
    await clearLocalSafely(ctx, "invalid message");
    return;
  }
  if (value.origin === ctx.origin) return;

  try {
    if (value.clear) {
      await ctx.guard.withNamespaceMutation(() => clearLocalNamespace(ctx));
    } else if (value.pattern !== undefined) {
      const pattern = value.pattern;
      await ctx.guard.withNamespaceMutation(() =>
        ctx.queueLocal(async () => {
          if (ctx.isClosed()) return;
          await local.delByPattern(physicalPattern(ctx.namespace, pattern));
        }),
      );
    } else if (value.keys) {
      const targets = value.keys.map((key) => physicalKey(ctx.namespace, key));
      await ctx.guard.withKeyMutations(targets, () =>
        ctx.queueLocal(async () => {
          if (ctx.isClosed()) return;
          if (isFunc(local.mdel)) {
            await local.mdel(targets);
            return;
          }
          for (const target of targets) await local.del(target);
        }),
      );
    }
  } catch (cause) {
    if (ctx.isClosed() || !ctx.local) return;
    ctx.logger.error("Cache invalidation handling failed; clearing the local namespace.", cause, {
      event: "cache.invalidationFailed",
    });
    await clearLocalSafely(ctx, "invalidation failure");
  }
}

/** 处理 Notifier 订阅重连事件：若实例仍开启，安全清空当前 L1 namespace 以防断线期间遗漏失效消息。 */
export async function handleReconnectEvent(ctx: InvalidationContext): Promise<void> {
  if (ctx.isClosed() || !ctx.local) return;
  ctx.logger.warn("Cache notifier reconnected; clearing the local namespace.", {
    event: "cache.notifierReconnected",
  });
  await clearLocalSafely(ctx, "notifier reconnect");
}
