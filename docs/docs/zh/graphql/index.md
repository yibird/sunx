---
title: GraphQL 快速开始
---

# GraphQL (`@sunxjs/graphql`)

`@sunxjs/graphql` 基于 **TC39 Stage 3 标准装饰器**（零 `reflect-metadata`）与原生 Bun HTTP / SSE / WebSocket 运行时构建，兼容 `graphql-js` `16.8.1+` 与 `17.x`，支持 **Code-First** 与 **Schema-First** 两种模式。

## 安装

```bash
bun add @sunxjs/graphql graphql
# 可选：WebSocket 订阅（graphql-transport-ws 协议）
bun add graphql-ws
```

:::tip 与 NestJS 的两个关键差异
1. **方法级 `@Args`**：TC39 Stage 3 标准装饰器不支持参数装饰器，`@Args("id", () => ID)` 写在方法上方并按声明顺序绑定到形参（写在参数位置会报 `TS1206`）。
2. **`providers` 自动发现 vs `resolvers`**：Code-First `@Resolver()` 类放到模块 `providers` 即可自动发现（或用 `resolverClasses` 显式指定）；`GraphQLModule.forRoot({ resolvers })` 仅用于 Schema-First 的普通解析器映射对象。
:::

## 快速开始（Code-First）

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

  // TC39 标准装饰器不支持参数装饰器，@Args 写在方法上，顺序与参数列表一致
  @Query(() => Cat, { nullable: true })
  @Args("id", () => ID)
  cat(id: string): Cat | undefined {
    return this.items.find((c) => c.id === id);
  }

  // 支持 Standard Schema（Zod / Valibot / ArkType）自动校验，失败返回 BAD_USER_INPUT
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
      path: "/graphql", // 默认 /graphql（同时匹配 /graphql/）
      autoSchemaFile: "schema.gql", // 仅当 SDL 变化时写入，避免 bun --watch 循环重启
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

## 内建标量、枚举、接口、联合类型与映射类型

| 能力 | API |
|---|---|
| 内建标量 | `String`、`Boolean`、`Number` / `Float`、`Int`、`ID`、`Date` / `DateTime`、`JSONObject` |
| 枚举 | `registerEnumType(Breed, { name: "Breed", valuesMap: { ... } })` |
| 接口 | `@InterfaceType({ resolveType })` + 子类继承 |
| 联合类型 | `createUnionType({ name: "SearchResult", types: () => [Cat, Owner], resolveType })` |
| 映射类型 | `PartialType`、`PickType`、`OmitType`、`IntersectionType`、`@HideField()` |
| 参数对象 | `@ArgsType()` + `@Args(() => MyArgs)` |

## GraphQL over HTTP 特性

- `POST` JSON（非 JSON 返回 `415`，超 `maxBodySize` 返回 `413`，批量数组体返回 `400`）
- `GET` 查询（Mutation 返回 `405` 与 `Allow: POST`）
- `OPTIONS` 返回 `204` 与 `Allow: GET, POST, OPTIONS`
- `Accept: application/graphql-response+json` 内容协商（语法/校验错误返回 `400`）
- 非生产环境默认开启带严格 CSP（SHA-256 脚本哈希 + `frame-ancestors 'none'`）的 GraphiQL IDE
