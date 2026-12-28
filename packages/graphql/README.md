# @sunxjs/graphql

`@sunxjs/core` 与 `@sunxjs/http` 的生产级 GraphQL 模块，基于 **TC39 Stage 3 标准装饰器**（零 `reflect-metadata`）与原生 Bun HTTP / SSE / WebSocket 运行时构建。

## 特性

- **双模式 Schema**：
  - **Code-First**：`@ObjectType`、`@InputType`、`@InterfaceType`、`@ArgsType`、`@Field`、`@HideField`、`registerEnumType`、`createUnionType`、`PartialType` / `PickType` / `OmitType` / `IntersectionType`、`autoSchemaFile`（仅内容变更时写入）、`sortSchema`、`orphanedTypes`、`transformSchema`
  - **Schema-First**：`typeDefs`、`typePaths`（`Bun.Glob` 自动合并与 `extend type`）、`resolvers` 映射、`@Resolver("TypeName")` 严格启动校验
- **性能与安全防护**：
  - O(1) LRU `DocumentCache`（仅缓存 `<= 8 KB` 合法已校验文档）
  - `depthLimit(n)` / `complexityLimit(n)`（具名 Fragment 记忆化防指数展开 DoS）
  - `maxTokens`、`maxBodySize`（流式字节截断返回 413，WS 超限以 1009 关闭）
  - 生产环境默认关闭自省（`noIntrospection`）并开启错误掩码（`maskErrors`）
- **GraphQL over HTTP / SSE / WebSocket**：
  - `POST` JSON、`GET` 查询（Mutation 返回 `405`）、`OPTIONS`（`204`）、`Accept: application/graphql-response+json` 内容协商
  - 内置 `graphql-sse` 兼容 SSE 订阅流与可选 `graphql-ws` (`graphql-transport-ws`) WebSocket 适配器
  - 带严格 CSP 的 GraphiQL IDE（非生产环境默认开启）
- **请求级 DataLoader 与强类型 PubSub**：`defineLoader()`、`Loader`、`PubSub`（有界队列防慢消费者内存膨胀）
- **校验、守卫与错误处理**：`@Args({ schema })` 原生支持 Standard Schema（Zod / Valibot / ArkType）；字段级 `@UseGuards` / `@UseInterceptors`；`HttpError` 状态码自动映射、`errorMapper`、`formatError` 与 `GRAPHQL_EVENTS`

## 安装

```bash
bun add @sunxjs/graphql graphql
# 可选：WebSocket 订阅
bun add graphql-ws
```

> **从 NestJS 迁移注意**：
> 1. 本包基于 **TC39 Stage 3 标准装饰器**（不支持参数装饰器），请将 `@Args("id", () => ID)` 写在**方法上方**（按从上到下顺序对应方法参数），而非写在参数位置。
> 2. Code-First `@Resolver()` 类只需放进模块 `providers` 即可自动发现（或通过 `resolverClasses` 显式列出）；`resolvers` 选项仅用于 Schema-First 映射对象。

## 快速开始

```ts
import { Injectable, Module } from "@sunxjs/core";
import { HttpFactory, HttpModule } from "@sunxjs/http";
import {
  Args,
  Field,
  GraphQLMiddleware,
  GraphQLModule,
  ID,
  ObjectType,
  Query,
  Resolver,
} from "@sunxjs/graphql";

@ObjectType()
class Cat {
  @Field(() => ID)
  id!: string;

  @Field(String)
  name!: string;
}

@Injectable()
@Resolver(() => Cat)
class CatsResolver {
  @Query(() => [Cat])
  cats(): Cat[] {
    return [{ id: "1", name: "Tom" }];
  }

  @Query(() => Cat, { nullable: true })
  @Args("id", () => ID)
  cat(id: string): Cat | undefined {
    return id === "1" ? { id: "1", name: "Tom" } : undefined;
  }
}

@Module({
  imports: [
    GraphQLModule.forRoot({
      autoSchemaFile: "schema.gql",
      maxDepth: 10,
      maxComplexity: 200,
    }),
    HttpModule.forRoot({
      middleware: [GraphQLMiddleware],
    }),
  ],
  providers: [CatsResolver],
})
class AppModule {}

const app = await HttpFactory.create(AppModule);
await app.listen(3000);
```

## 命令

```bash
bun run --cwd packages/graphql typecheck
bun run --cwd packages/graphql test
```
