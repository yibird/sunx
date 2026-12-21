---
title: Schema-First
---

# Schema-First Mode

In Schema-First mode, SDL (`.graphql` files or inline strings) is the single source of truth. Resolver classes and the `resolvers` map bind to it by name. Boot-time validation (`app.init()`) fails fast if any `@Query`, `@Mutation`, `@Subscription`, or `@ResolveField` method does not match a declared SDL field.

## Using `typePaths` and `typeDefs`

```ts
import { Module } from "@sunxjs/core";
import { GraphQLModule } from "@sunxjs/graphql";
import { GraphQLScalarType, Kind } from "graphql";

const Upper = new GraphQLScalarType({
  name: "Upper",
  serialize: (v) => String(v).toUpperCase(),
  parseValue: (v) => String(v).toUpperCase(),
  parseLiteral: (ast) => (ast.kind === Kind.STRING ? ast.value.toUpperCase() : null),
});

@Module({
  imports: [
    GraphQLModule.forRoot({
      // Bun.Glob patterns: sorted, merged, and supports `extend type`
      typePaths: ["src/**/*.graphql"],
      // Inline SDL strings can also be combined with typePaths
      typeDefs: `extend type Query { version: String! }`,
      // Bind custom scalars, __resolveType / __isTypeOf, and plain field resolvers
      resolvers: {
        Upper, // compatible with both graphql-js 16 and 17 (including coerce* methods)
        Node: {
          __resolveType: (value) => ("ownerId" in value ? "Cat" : "Owner"),
        },
        Query: {
          version: () => "1.0.0",
        },
      },
    }),
  ],
})
export class AppModule {}
```

## Binding `@Resolver("TypeName")`

```ts
import { Injectable } from "@sunxjs/core";
import { Args, Mutation, Parent, Query, ResolveField, Resolver } from "@sunxjs/graphql";
import { z } from "zod";

@Injectable()
@Resolver("Cat")
export class CatsResolver {
  @Query()
  cats() {
    return [{ id: "1", name: "tom", ownerId: "o1" }];
  }

  @Query("cat")
  @Args("id")
  findOne(id: string) {
    return id === "1" ? { id: "1", name: "tom", ownerId: "o1" } : null;
  }

  @ResolveField()
  @Parent()
  owner(cat: { ownerId: string }) {
    return { id: cat.ownerId, name: "Alice" };
  }

  @Mutation()
  @Args({ schema: z.object({ name: z.string().min(1) }) })
  createCat(input: { name: string }) {
    return { id: "2", name: input.name, ownerId: "o1" };
  }
}
```
