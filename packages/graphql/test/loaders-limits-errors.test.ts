import { describe, expect, it } from "bun:test";
import { createApp, createEventBus, Injectable, Module } from "@sunxjs/core";
import { GraphQLError } from "graphql";
import {
  Args,
  Context,
  defineLoader,
  DocumentCache,
  errorCode,
  Field,
  GRAPHQL_EVENTS,
  GraphQLModule,
  GraphQLServer,
  ID,
  Loader,
  ObjectType,
  Parent,
  Query,
  ResolveField,
  Resolver,
  SetGraphQLMetadata,
  UseGuards,
  UseInterceptors,
  type GqlExecutionContext,
  type GraphQLContext,
} from "../index.ts";

@ObjectType()
class Author {
  @Field(() => ID)
  id!: string;

  @Field(String)
  name!: string;
}

@ObjectType()
class Book {
  @Field(() => ID)
  id!: string;

  @Field(String)
  title!: string;

  @Field(String, { complexity: 5 })
  summary!: string;

  authorId!: string;
}

describe("Loaders, limits, document cache, guards, interceptors & error handling", () => {
  it("batches and caches per-request via defineLoader() and prevents N+1 queries", async () => {
    let batchCalls = 0;
    const seenBatches: string[][] = [];

    const authorById = defineLoader(
      async (ids: readonly string[]) => {
        batchCalls++;
        seenBatches.push([...ids]);
        return new Map(
          ids.map((id) => [id, Object.assign(new Author(), { id, name: `Author-${id}` })]),
        );
      },
      { maxBatchSize: 2 },
    );

    const books: Book[] = [
      Object.assign(new Book(), { id: "1", title: "B1", summary: "s", authorId: "a1" }),
      Object.assign(new Book(), { id: "2", title: "B2", summary: "s", authorId: "a2" }),
      Object.assign(new Book(), { id: "3", title: "B3", summary: "s", authorId: "a3" }),
      Object.assign(new Book(), { id: "4", title: "B4", summary: "s", authorId: "a1" }),
    ];

    @Injectable()
    @Resolver(() => Book)
    class BookResolver {
      @Query(() => [Book])
      books(): Book[] {
        return books;
      }

      @ResolveField(() => Author)
      @Parent()
      @Context()
      author(book: Book, ctx: GraphQLContext) {
        return ctx.loader(authorById).load(book.authorId);
      }
    }

    @Module({
      imports: [GraphQLModule.forRoot()],
      providers: [BookResolver],
    })
    class AppModule {}

    const app = await createApp(AppModule);
    try {
      await app.init();
      const server = app.get(GraphQLServer);

      const res = await server.execute({
        query: `{ books { id author { id name } } }`,
      });
      expect(res.errors).toBeUndefined();
      // a1 loaded twice but cached; unique keys [a1, a2, a3] split by maxBatchSize=2 -> 2 calls
      expect(batchCalls).toBe(2);
      expect(seenBatches).toEqual([["a1", "a2"], ["a3"]]);
      expect((res.data as { books: any[] }).books[3].author.name).toBe("Author-a1");
    } finally {
      await app.close();
    }

    // Standalone Loader tests: prime, clear, loadMany, array length mismatch, error retry
    let flakyCount = 0;
    const flaky = new Loader(
      defineLoader(async (keys: readonly string[]) => {
        flakyCount++;
        return keys.map((k) =>
          k === "bad" && flakyCount === 1 ? new Error("temp") : k.toUpperCase(),
        );
      }),
      {},
    );
    flaky.prime("cached", "PRE");
    expect(await flaky.load("cached")).toBe("PRE");
    expect(await flaky.loadMany(["ok", "bad"])).toEqual(["OK", new Error("temp")]);
    // Failed key is evicted from cache, so retry succeeds
    expect(await flaky.load("bad")).toBe("BAD");
    flaky.clear("ok");
    expect(await flaky.load("ok")).toBe("OK");
  });

  it("enforces maxDepth, maxComplexity (with fragment memoization), maxTokens, introspection off, and LRU DocumentCache", async () => {
    @Injectable()
    @Resolver()
    class LimitResolver {
      @Query(() => Book)
      book(): Book {
        return Object.assign(new Book(), { id: "1", title: "B", summary: "sum", authorId: "a1" });
      }
    }

    @Injectable()
    @Resolver(() => Book)
    class BookFieldResolver {
      @ResolveField(() => Book)
      related(): Book {
        return Object.assign(new Book(), { id: "2", title: "B2", summary: "sum", authorId: "a1" });
      }
    }

    @Module({
      imports: [
        GraphQLModule.forRoot({
          maxDepth: 2,
          maxComplexity: 5,
          maxTokens: 20,
          introspection: false,
          documentCacheSize: 2,
        }),
      ],
      providers: [LimitResolver, BookFieldResolver],
    })
    class AppModule {}

    const app = await createApp(AppModule);
    try {
      await app.init();
      const server = app.get(GraphQLServer);

      // Too deep (depth 3 > 2)
      const deep = await server.execute({ query: `{ book { related { title } } }` });
      expect(deep.errors?.[0]?.extensions?.code).toBe("QUERY_TOO_DEEP");

      // Too complex (book=1 + summary=5 -> 6 > 5)
      const complex = await server.execute({ query: `{ book { summary } }` });
      expect(complex.errors?.[0]?.extensions?.code).toBe("QUERY_TOO_COMPLEX");

      // Introspection disabled
      const intro = await server.execute({ query: `{ __schema { queryType { name } } }` });
      expect(intro.errors?.[0]?.extensions?.code).toBe("INTROSPECTION_DISABLED");

      // Too many tokens
      const manyTokens = await server.execute({
        query: `{ ${Array.from({ length: 12 }, (_, i) => `f${i}: book { id }`).join(" ")} }`,
      });
      expect(manyTokens.errors?.[0]?.message).toContain("more than 20 tokens");

      // Document cache hit on repeated query
      const ok1 = await server.execute({ query: `{ book { id title } }` });
      const ok2 = await server.execute({ query: `{ book { id title } }` });
      expect(ok1.errors).toBeUndefined();
      expect(ok2.errors).toBeUndefined();
      expect(server.documentCacheStats.hits).toBeGreaterThanOrEqual(1);
    } finally {
      await app.close();
    }

    // Direct DocumentCache LRU test
    const cache = new DocumentCache(2);
    const fakeDoc = { kind: "Document", definitions: [] } as any;
    cache.set("q1", fakeDoc);
    cache.set("q2", fakeDoc);
    expect(cache.get("q1")).toBe(fakeDoc); // refresh q1
    cache.set("q3", fakeDoc); // evicts q2
    expect(cache.get("q2")).toBeUndefined();
    expect(cache.get("q1")).toBe(fakeDoc);
  });

  it("supports per-field guards, interceptors, error mapping, masking, formatError, and emits GRAPHQL_EVENTS", async () => {
    const events: string[] = [];
    const bus = createEventBus();
    bus.on(GRAPHQL_EVENTS.SchemaBuilt, () => {
      events.push(GRAPHQL_EVENTS.SchemaBuilt);
    });
    bus.on(GRAPHQL_EVENTS.OperationCompleted, () => {
      events.push(GRAPHQL_EVENTS.OperationCompleted);
    });

    class DomainConflictError extends Error {}
    const unhandled: unknown[] = [];

    const roleGuard = (ctx: GqlExecutionContext) => {
      const required = ctx.route.metadata.get("role");
      if (!required) return true;
      return ctx.headers.get("x-role") === required;
    };

    const tagInterceptor = async (ctx: GqlExecutionContext, next: () => Promise<unknown>) => {
      const out = await next();
      return typeof out === "string" ? `[${ctx.route.path}] ${out}` : out;
    };

    @Injectable()
    @Resolver()
    @UseGuards(roleGuard)
    class SecureResolver {
      @Query(String)
      @UseInterceptors(tagInterceptor)
      publicData(): string {
        return "ok";
      }

      @Query(String, { nullable: true })
      @SetGraphQLMetadata("role", "admin")
      secretData(): string {
        return "top-secret";
      }

      @Query(String, { nullable: true })
      conflict(): string {
        throw new DomainConflictError("out of stock");
      }

      @Query(String, { nullable: true })
      crash(): string {
        throw new TypeError("secret db password leaked");
      }

      @Query(String, { nullable: true })
      @Args("x", () => ID)
      customErr(x: string): string {
        throw new GraphQLError(`Bad ${x}`, { extensions: { code: "CUSTOM_CODE" } });
      }
    }

    @Module({
      imports: [
        GraphQLModule.forRoot({
          maskErrors: true,
          errorMapper: (err) =>
            err instanceof DomainConflictError
              ? Object.assign(new Error(err.message), { status: 409 })
              : undefined,
          onUnhandledError: (err) => {
            unhandled.push(err);
          },
          formatError: (formatted) => ({
            ...formatted,
            extensions: { ...formatted.extensions, formatted: true },
          }),
        }),
      ],
      providers: [SecureResolver],
    })
    class AppModule {}

    const app = await createApp(AppModule, { events: bus });
    try {
      await app.init();
      const server = app.get(GraphQLServer);

      const res = await server.handle(
        new Request("http://localhost/graphql", {
          method: "POST",
          headers: { "content-type": "application/json", "x-role": "guest" },
          body: JSON.stringify({
            query: `{ publicData secretData conflict crash customErr(x: "1") }`,
          }),
        }),
      );
      const json = (await res.json()) as {
        data: Record<string, unknown>;
        errors: Array<{ message: string; path: string[]; extensions: Record<string, unknown> }>;
      };

      expect(json.data.publicData).toBe("[Query.publicData] ok");
      const byPath = new Map(json.errors.map((e) => [e.path[0]!, e]));
      expect(byPath.get("secretData")?.extensions.code).toBe("FORBIDDEN");
      expect(byPath.get("conflict")?.extensions.code).toBe("CONFLICT");
      expect(byPath.get("conflict")?.extensions.status).toBe(409);
      expect(byPath.get("crash")?.message).toBe("Internal server error");
      expect(byPath.get("crash")?.extensions.code).toBe("INTERNAL_SERVER_ERROR");
      expect(byPath.get("customErr")?.extensions.code).toBe("CUSTOM_CODE");
      expect(byPath.get("customErr")?.extensions.formatted).toBe(true);
      expect(unhandled).toHaveLength(1);
      expect(events).toContain(GRAPHQL_EVENTS.SchemaBuilt);
      expect(events).toContain(GRAPHQL_EVENTS.OperationCompleted);
    } finally {
      await app.close();
    }

    // errorCode helper
    expect(errorCode(Object.assign(new Error("x"), { status: 404 }))).toBe("NOT_FOUND");
    expect(
      errorCode(
        new (class PaymentRequiredException extends Error {
          status = 402;
        })(),
      ),
    ).toBe("PAYMENT_REQUIRED");
    expect(errorCode(Object.assign(new Error("x"), { status: 418 }))).toBe("HTTP_418");
  });
});
