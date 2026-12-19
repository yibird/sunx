---
title: Loader、限流与错误
---

# Loader、限流、守卫与错误处理

## 请求级 DataLoader（消除 N+1）

`defineLoader()` 在服务单例上声明批量加载函数，实际缓存与批处理通过 `context.loader(def)` 按请求隔离：

```ts
import { Injectable } from "@sunxjs/core";
import {
  Context,
  defineLoader,
  Parent,
  ResolveField,
  Resolver,
  type GraphQLContext,
} from "@sunxjs/graphql";

@Injectable()
export class OwnersService {
  readonly byId = defineLoader(
    async (ids: readonly string[], ctx: GraphQLContext) => {
      const rows = await fetchOwners(ids, ctx.user);
      return new Map(rows.map((r) => [r.id, r]));
    },
    { maxBatchSize: 100 },
  );
}

@Injectable()
@Resolver(() => Cat)
export class CatsResolver {
  static inject = [OwnersService] as const;
  constructor(private readonly owners: OwnersService) {}

  @ResolveField(() => Owner)
  @Parent()
  @Context()
  owner(cat: Cat, ctx: GraphQLContext) {
    return ctx.loader(this.owners.byId).load(cat.ownerId);
  }
}
```

特性：
- 同一微任务循环内自动合并重复键与并发 `load()`；
- 支持返回 `Map` 或与 `keys` 等长的数组（长度不匹配时整批失败）；
- 失败键自动从缓存剔除，允许重试；提供 `loadMany()`、`prime()`、`clear()`。

## 深度、复杂度、Token 与文档缓存

```ts
GraphQLModule.forRoot({
  maxDepth: 10, // 超过深度返回 QUERY_TOO_DEEP
  maxComplexity: 200, // 字段默认成本 1，可在 @Field / @ResolveField 中设 complexity
  maxTokens: 10_000, // 超过 token 上限立即终止 parse()
  maxBodySize: "1mb", // 流式截断 POST 请求体（413）与 WS 消息（1009）
  introspection: process.env.NODE_ENV !== "production", // 生产默认禁用 __schema / __type
  documentCacheSize: 1000, // O(1) LRU 文档缓存，仅缓存 <= 8 KB 合法已校验文档（0 关闭）
});
```

`depthLimit(n)` 与 `complexityLimit(n)` 均对具名 Fragment 执行单次记忆化，防止指数级展开 DoS；自省字段默认不计入深度/复杂度限制。

## 守卫、拦截器与错误处理

- **字段级增强器**：`@UseGuards()`、`@UseInterceptors()`、`@SetGraphQLMetadata()` 可用于类、方法或 `GraphQLModule.forRoot({ guards, interceptors })`。Guard 返回 `false` 时仅当前字段返回 `FORBIDDEN`（`status: 403`），不影响同请求的其它字段。
- **错误格式化管线**：`errorMapper` → `extensions.code` / `HttpError` 状态码映射 → 生产环境错误掩码（`maskErrors`）与 `onUnhandledError` 上报 → `formatError(formatted, error)` 终态定制。
- **可观测事件**：通过 Core `EventBus` 发布 `GRAPHQL_EVENTS`（`graphql.schema.built`、`graphql.operation.{started,completed,failed}`、`graphql.subscription.{started,completed}`）。
