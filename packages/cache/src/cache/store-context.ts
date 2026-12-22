import type { CacheSerializer, CacheSetOptions, CacheStore } from "../contracts.ts";
import type { InvalidationContext } from "./invalidation.ts";

/** 读写和失效通知共享同一组存储、代际检查和本地写队列。 */
export interface CacheStoreContext extends InvalidationContext {
  readonly serializer: CacheSerializer;
  readonly remote: CacheStore | undefined;
  readonly localBackfillTtl: number;
  assertOpen(): void;
  physicalKey(key: string): string;
  resolveTtl(options: CacheSetOptions | undefined): number;
  readError(
    operation: "get" | "has" | "getTtl" | "delByPattern",
    store: string,
    cause: unknown,
  ): void;
}
