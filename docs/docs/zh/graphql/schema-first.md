---
title: Schema-First
---

# Schema-First 模式

在 Schema-First 模式下，SDL（`.graphql` 文件或字符串）是唯一真相来源，Resolver 类与 `resolvers` 映射按名称绑定到 SDL。启动期（`app.init()`）会严格校验：任何不存在于 SDL 的 `@Query` / `@Mutation` / `@Subscription` / `@ResolveField` 方法都会立即报错。

## 使用 `typePaths` 与 `typeDefs`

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
      // Bun.Glob 语法：按排序合并多个 SDL 文件，支持 extend type
      typePaths: ["src/**/*.graphql"],
      // 也可直接传 SDL 字符串或字符串数组（可与 typePaths 组合）
      typeDefs: `extend type Query { version: String! }`,
      // 绑定自定义标量、__resolveType / __isTypeOf 以及轻量函数式 Resolver
      resolvers: {
        Upper, // 自动适配 graphql-js 16 与 17（含 coerce* 方法）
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

## 绑定 `@Resolver("TypeName")`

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
