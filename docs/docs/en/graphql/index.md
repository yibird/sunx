---
title: GraphQL Quick Start
---

# GraphQL (`@sunxjs/graphql`)

`@sunxjs/graphql` is built on **TC39 Stage 3 standard decorators** (zero `reflect-metadata`) and Bun's native HTTP / SSE / WebSocket runtime. It supports `graphql-js` `16.8.1+` and `17.x`, in both **Code-First** and **Schema-First** modes.

## Installation

```bash
bun add @sunxjs/graphql graphql
# Optional: WebSocket subscriptions (graphql-transport-ws protocol)
bun add graphql-ws
```

## Quick Start (Code-First)

```ts
// src/cats/cat.model.ts
import { DateTime, Field, Float, ID, Int, ObjectType } from "@sunxjs/graphql";

@ObjectType()
export class Cat {
  @Field(() => ID)
  id!: string;

  @Field(String)
  name!: string;

  @Field(() => Int)
  age!: number;

  @Field(() => Float, { nullable: true })
  weightKg?: number | null;

  @Field(() => DateTime)
  adoptedAt!: Date;
}
```

```ts
// src/cats/cats.resolver.ts
import { Injectable } from "@sunxjs/core";
import { Args, ID, Mutation, Query, Resolver } from "@sunxjs/graphql";
import { z } from "zod";
import { Cat } from "./cat.model";

@Injectable()
@Resolver(() => Cat)
export class CatsResolver {
  private readonly items: Cat[] = [
    { id: "1", name: "Tom", age: 3, adoptedAt: new Date("2025-01-01T00:00:00Z") },
  ];

  @Query(() => [Cat])
  cats(): Cat[] {
    return this.items;
  }

  // Standard decorators have no parameter decorators; stack @Args in parameter order
  @Query(() => Cat, { nullable: true })
  @Args("id", () => ID)
  cat(id: string): Cat | undefined {
    return this.items.find((c) => c.id === id);
  }

  // Native Standard Schema validation (Zod / Valibot / ArkType) -> BAD_USER_INPUT
  @Mutation(() => Cat)
  @Args("name", String, { schema: z.string().min(2) })
  @Args("age", () => Int, { schema: z.number().int().min(0) })
  createCat(name: string, age: number): Cat {
    const next: Cat = {
      id: String(this.items.length + 1),
      name,
      age,
      adoptedAt: new Date(),
    };
    this.items.push(next);
    return next;
  }
}
```

```ts
// src/app.module.ts
import { Module } from "@sunxjs/core";
import { HttpFactory, HttpModule } from "@sunxjs/http";
import { GraphQLMiddleware, GraphQLModule } from "@sunxjs/graphql";
import { CatsResolver } from "./cats/cats.resolver";

@Module({
  imports: [
    GraphQLModule.forRoot({
      path: "/graphql",
      autoSchemaFile: "schema.gql", // writes only when SDL changes
      sortSchema: true,
      maxDepth: 10,
      maxComplexity: 200,
    }),
    HttpModule.forRoot({
      middleware: [GraphQLMiddleware],
    }),
  ],
  providers: [CatsResolver],
})
export class AppModule {}

const app = await HttpFactory.create(AppModule);
await app.listen(3000);
```

## Built-in Scalars, Enums, Interfaces, Unions & Mapped Types

| Feature | API |
|---|---|
| Built-in scalars | `String`, `Boolean`, `Number` / `Float`, `Int`, `ID`, `Date` / `DateTime`, `JSONObject` |
| Enums | `registerEnumType(Breed, { name: "Breed", valuesMap: { ... } })` |
| Interfaces | `@InterfaceType({ resolveType })` + subclass inheritance |
| Unions | `createUnionType({ name: "SearchResult", types: () => [Cat, Owner], resolveType })` |
| Mapped types | `PartialType`, `PickType`, `OmitType`, `IntersectionType`, `@HideField()` |
| Argument types | `@ArgsType()` + `@Args(() => MyArgs)` |

## GraphQL over HTTP

- `POST` JSON (`415` for non-JSON, `413` above `maxBodySize`, `400` for batched array bodies)
- `GET` queries (`405` with `Allow: POST` for mutations)
- `OPTIONS` (`204` with `Allow: GET, POST, OPTIONS`)
- `Accept: application/graphql-response+json` negotiation (`400` on validation/parse errors)
- GraphiQL IDE enabled outside production with strict CSP (SHA-256 script hash + `frame-ancestors 'none'`)
