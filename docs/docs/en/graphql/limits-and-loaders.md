---
title: Loaders, Limits & Errors
---

# Loaders, Limits, Guards & Error Handling

## Per-Request DataLoader (Prevent N+1)

Declare loaders once with `defineLoader()` on a singleton service; call `context.loader(def)` inside resolvers for isolated per-request batching and memoization:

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

Highlights:
- Batches sibling `load()` calls within the same microtask and deduplicates keys.
- Accepts either a `Map` or a positional array matching `keys.length` (mismatched length rejects the batch).
- Evicts failed keys from cache so subsequent retries work; ships `loadMany()`, `prime()`, and `clear()`.

## Depth, Complexity, Tokens & Document Cache

```ts
GraphQLModule.forRoot({
  maxDepth: 10, // rejects deeper operations with QUERY_TOO_DEEP
  maxComplexity: 200, // fields cost 1 by default; override via `complexity` on @Field / @ResolveField
  maxTokens: 10_000, // aborts parsing past token budget
  maxBodySize: "1mb", // streaming guard for POST (413) and WS frames (close 1009)
  introspection: process.env.NODE_ENV !== "production", // disabled by default in production
  documentCacheSize: 1000, // O(1) LRU cache for valid docs <= 8 KB (0 disables)
});
```

Both `depthLimit(n)` and `complexityLimit(n)` memoize each named fragment once per validation to prevent exponential fragment-spread DoS, and exclude introspection fields.

## Guards, Interceptors & Error Handling

- **Per-field enhancers**: `@UseGuards()`, `@UseInterceptors()`, and `@SetGraphQLMetadata()` work on resolver classes, methods, or globally via `GraphQLModule.forRoot({ guards, interceptors })`. A guard returning `false` fails only that field with `FORBIDDEN` (`status: 403`).
- **Error formatting pipeline**: `errorMapper` → `extensions.code` / `HttpError` status mapping → production error masking (`maskErrors`) + `onUnhandledError` reporting → `formatError(formatted, error)`.
- **Observability events**: publishes `GRAPHQL_EVENTS` (`graphql.schema.built`, `graphql.operation.{started,completed,failed}`, `graphql.subscription.{started,completed}`) on the Core `EventBus`.
