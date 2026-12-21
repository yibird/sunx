import { describe, expect, it } from "bun:test";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { createApp, Injectable, LifecycleError, Module } from "@sunxjs/core";
import { GraphQLScalarType, Kind } from "graphql";
import { z } from "zod";
import {
  Args,
  GraphQLModule,
  GraphQLSchemaError,
  GraphQLServer,
  Mutation,
  Parent,
  Query,
  ResolveField,
  Resolver,
} from "../index.ts";

const UpperScalar = new GraphQLScalarType({
  name: "Upper",
  serialize: (v) => String(v).toUpperCase(),
  parseValue: (v) => String(v).toUpperCase(),
  parseLiteral: (ast) => (ast.kind === Kind.STRING ? ast.value.toUpperCase() : null),
});

describe("Schema-first GraphQL", () => {
  it("loads SDL from typeDefs + typePaths (Bun.Glob), merges extend type, and binds class & map resolvers", async () => {
    const dir = mkdtempSync(join(tmpdir(), "sunx-gql-sf-"));
    writeFileSync(
      join(dir, "base.graphql"),
      `
        scalar Upper
        interface Node { id: ID! }
        type Cat implements Node { id: ID!, name: Upper!, owner: Owner! }
        type Owner implements Node { id: ID!, name: String! }
        type Query { cats: [Cat!]!, cat(id: ID!): Cat, version: String! }
        type Mutation { createCat(name: String!): Cat! }
      `,
    );
    writeFileSync(
      join(dir, "ext.graphql"),
      `extend type Query { greeting(name: String!): String! }`,
    );

    const cats = [{ id: "1", name: "tom", ownerId: "o1" }];
    const owners = [{ id: "o1", name: "Alice" }];

    @Injectable()
    @Resolver("Cat")
    class CatsResolver {
      @Query()
      cats() {
        return cats;
      }

      @Query("cat")
      @Args("id")
      findOne(id: string) {
        return cats.find((c) => c.id === id) ?? null;
      }

      @ResolveField()
      @Parent()
      owner(cat: { ownerId: string }) {
        return owners.find((o) => o.id === cat.ownerId);
      }

      @Mutation()
      @Args({ schema: z.object({ name: z.string().min(1) }) })
      createCat(input: { name: string }) {
        const next = { id: String(cats.length + 1), name: input.name, ownerId: "o1" };
        cats.push(next);
        return next;
      }
    }

    const pattern = join(dir, "*.graphql").replace(/\\/g, "/");

    @Module({
      imports: [
        GraphQLModule.forRoot({
          typePaths: [pattern],
          resolvers: {
            Upper: UpperScalar,
            Node: {
              __resolveType: (value) => ("ownerId" in value ? "Cat" : "Owner"),
            },
            Query: {
              version: () => "1.0.0",
              greeting: (_parent: unknown, args: { name: string }) => `Hello, ${args.name}!`,
            },
          },
        }),
      ],
      providers: [CatsResolver],
    })
    class AppModule {}

    const app = await createApp(AppModule);
    try {
      await app.init();
      const server = app.get(GraphQLServer);

      const res = await server.execute({
        query: `{ version greeting(name: "Sunx") cats { id name owner { name } } }`,
      });
      expect(res.errors).toBeUndefined();
      expect(res.data).toEqual({
        version: "1.0.0",
        greeting: "Hello, Sunx!",
        cats: [{ id: "1", name: "TOM", owner: { name: "Alice" } }],
      });

      const created = await server.execute({
        query: `mutation { createCat(name: "luna") { id name } }`,
      });
      expect(created.errors).toBeUndefined();
      expect(created.data).toEqual({ createCat: { id: "2", name: "LUNA" } });
    } finally {
      await app.close();
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it("fails boot when a resolver method has no matching field in SDL or typePaths matches nothing", async () => {
    @Injectable()
    @Resolver()
    class BadResolver {
      @Query()
      nonExistent() {
        return "oops";
      }
    }

    @Module({
      imports: [GraphQLModule.forRoot({ typeDefs: "type Query { ok: Boolean! }" })],
      providers: [BadResolver],
    })
    class BadFieldApp {}

    const app1 = await createApp(BadFieldApp);
    try {
      await app1.init();
      throw new Error("Expected init to fail");
    } catch (error) {
      expect(error).toBeInstanceOf(LifecycleError);
      expect((error as Error).cause).toBeInstanceOf(GraphQLSchemaError);
    }
    await app1.close();

    @Module({
      imports: [GraphQLModule.forRoot({ typePaths: ["does-not-exist-xyz/*.graphql"] })],
    })
    class BadGlobApp {}

    const app2 = await createApp(BadGlobApp);
    try {
      await app2.init();
      throw new Error("Expected init to fail");
    } catch (error) {
      expect(error).toBeInstanceOf(LifecycleError);
      expect((error as Error).cause).toBeInstanceOf(GraphQLSchemaError);
    }
    await app2.close();
  });
});
