import { describe, expect, it } from "bun:test";
import { existsSync, mkdtempSync, readFileSync, rmSync, statSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { createApp, Injectable, Module } from "@sunxjs/core";
import { z } from "zod";
import {
  Args,
  createUnionType,
  DateTime,
  Field,
  Float,
  GraphQLModule,
  GraphQLSchemaHost,
  GraphQLServer,
  HideField,
  ID,
  InputType,
  Int,
  InterfaceType,
  IntersectionType,
  JSONObject,
  Mutation,
  ObjectType,
  OmitType,
  Parent,
  PartialType,
  PickType,
  Query,
  registerEnumType,
  ResolveField,
  Resolver,
} from "../index.ts";

enum Breed {
  Persian = "persian",
  Siamese = "siamese",
  Tabby = "tabby",
}

registerEnumType(Breed, {
  name: "Breed",
  description: "A cat breed",
  valuesMap: {
    Tabby: { description: "A coat pattern", deprecationReason: "Not a breed" },
  },
});

@InterfaceType({ description: "Something with an id" })
abstract class Node {
  @Field(() => ID)
  id!: string;
}

@ObjectType()
class Owner extends Node {
  @Field(String)
  name!: string;
}

@ObjectType()
class Cat extends Node {
  @Field(String)
  name!: string;

  @Field(() => Int)
  age!: number;

  @Field(() => Float, { nullable: true })
  weightKg?: number | null;

  @Field(() => Breed)
  breed!: Breed;

  @Field(() => DateTime)
  adoptedAt!: Date;

  @Field(() => JSONObject, { nullable: true })
  meta?: Record<string, unknown> | null;

  ownerId!: string;
}

const SearchResult = createUnionType({
  name: "SearchResult",
  types: () => [Cat, Owner] as const,
  resolveType: (value) => ("ownerId" in value ? "Cat" : "Owner"),
});

@InputType()
class CreateCatInput {
  @Field(String)
  name!: string;

  @Field(() => Int)
  age!: number;

  @Field(() => Breed)
  breed!: Breed;

  @Field(String)
  ownerId!: string;
}

@InputType()
class UpdateCatInput extends PartialType(CreateCatInput) {}

@InputType()
class RenameCatInput extends PickType(CreateCatInput, ["name"] as const) {}

@InputType()
class CatWithoutOwnerInput extends OmitType(CreateCatInput, ["ownerId"] as const) {}

@ObjectType()
class Timestamped {
  @Field(() => DateTime)
  updatedAt!: Date;
}

@ObjectType()
class CatWithMeta extends IntersectionType(Cat, Timestamped) {
  @HideField()
  override weightKg?: number | null = undefined;
}

describe("Code-first GraphQL schema & resolvers", () => {
  it("builds schema with ObjectType, Interface, Union, Enum, Scalars, Mapped types, ResolveField, Zod validation, and autoSchemaFile", async () => {
    const dir = mkdtempSync(join(tmpdir(), "sunx-gql-cf-"));
    const schemaFile = join(dir, "schema.gql");

    const ownersData: Owner[] = [Object.assign(new Owner(), { id: "o1", name: "Alice" })];
    const catsData: Cat[] = [
      Object.assign(new Cat(), {
        id: "1",
        name: "Tom",
        age: 3,
        weightKg: 4.5,
        breed: Breed.Siamese,
        adoptedAt: new Date("2025-01-01T00:00:00.000Z"),
        meta: { indoor: true },
        ownerId: "o1",
      }),
    ];

    @Injectable()
    @Resolver(() => Cat)
    class CatsResolver {
      @Query(() => [Cat])
      cats(): Cat[] {
        return catsData;
      }

      @Query(() => Cat, { nullable: true })
      @Args("id", () => ID)
      cat(id: string): Cat | undefined {
        return catsData.find((c) => c.id === id);
      }

      @Query(() => [SearchResult])
      @Args("keyword", String)
      search(keyword: string): Array<Cat | Owner> {
        return [
          ...catsData.filter((c) => c.name.includes(keyword)),
          ...ownersData.filter((o) => o.name.includes(keyword)),
        ];
      }

      @Query(() => [Node])
      nodes(): Node[] {
        return [...catsData, ...ownersData];
      }

      @ResolveField(() => Owner)
      @Parent()
      owner(cat: Cat): Owner | undefined {
        return ownersData.find((o) => o.id === cat.ownerId);
      }

      @Mutation(() => Cat)
      @Args("input", () => CreateCatInput, {
        schema: z.object({
          name: z.string().min(2),
          age: z.number().int().min(0),
          breed: z.enum(Breed),
          ownerId: z.string().min(1),
        }),
      })
      createCat(input: CreateCatInput): Cat {
        const created = Object.assign(new Cat(), {
          ...input,
          id: String(catsData.length + 1),
          adoptedAt: new Date("2026-01-01T00:00:00.000Z"),
        });
        catsData.push(created);
        return created;
      }

      @Mutation(() => Cat, { nullable: true })
      @Args("id", () => ID)
      @Args("input", () => UpdateCatInput)
      updateCat(id: string, input: UpdateCatInput): Cat | undefined {
        const found = catsData.find((c) => c.id === id);
        if (!found) return undefined;
        if (input.name !== undefined) found.name = input.name;
        if (input.age !== undefined) found.age = input.age;
        if (input.breed !== undefined) found.breed = input.breed;
        return found;
      }
    }

    @Module({
      imports: [
        GraphQLModule.forRoot({
          autoSchemaFile: schemaFile,
          sortSchema: true,
          orphanedTypes: [RenameCatInput, CatWithoutOwnerInput, CatWithMeta],
        }),
      ],
      providers: [CatsResolver],
    })
    class AppModule {}

    const app = await createApp(AppModule);
    try {
      await app.init();
      const server = app.get(GraphQLServer);
      const schemaHost = app.get(GraphQLSchemaHost);

      expect(existsSync(schemaFile)).toBe(true);
      const sdl = readFileSync(schemaFile, "utf8");
      expect(sdl).toContain("interface Node");
      expect(sdl).toContain("type Cat implements Node");
      expect(sdl).toContain("union SearchResult = Cat | Owner");
      expect(sdl).toContain("enum Breed");
      expect(sdl).toContain("scalar DateTime");
      expect(sdl).toContain("scalar JSON");
      expect(sdl).toContain("input RenameCatInput");
      expect(sdl).toContain("input CatWithoutOwnerInput");
      expect(sdl).toContain("type CatWithMeta");
      // @HideField() removed weightKg from CatWithMeta
      const catWithMetaBlock = sdl.match(/type CatWithMeta\s*\{[\s\S]*?\}/)?.[0] ?? "";
      expect(catWithMetaBlock).not.toContain("weightKg");
      expect(schemaHost.printSchema()).toContain("type Query");

      // Query with ResolveField + scalars + enum
      const res = await server.execute({
        query: `{
          cat(id: "1") { id name age breed adoptedAt meta owner { id name } }
          search(keyword: "o") { __typename ... on Cat { name } ... on Owner { name } }
          nodes { __typename id }
        }`,
      });
      expect(res.errors).toBeUndefined();
      expect(res.data).toEqual({
        cat: {
          id: "1",
          name: "Tom",
          age: 3,
          breed: "Siamese",
          adoptedAt: "2025-01-01T00:00:00.000Z",
          meta: { indoor: true },
          owner: { id: "o1", name: "Alice" },
        },
        search: [{ __typename: "Cat", name: "Tom" }],
        nodes: [
          { __typename: "Cat", id: "1" },
          { __typename: "Owner", id: "o1" },
        ],
      });

      // Mutation with valid Zod input
      const created = await server.execute({
        query: `mutation($input: CreateCatInput!) { createCat(input: $input) { id name breed } }`,
        variables: {
          input: { name: "Milo", age: 2, breed: "Persian", ownerId: "o1" },
        },
      });
      expect(created.errors).toBeUndefined();
      expect(created.data).toEqual({
        createCat: { id: "2", name: "Milo", breed: "Persian" },
      });

      // Mutation failing Zod validation -> BAD_USER_INPUT
      const invalid = await server.execute({
        query: `mutation($input: CreateCatInput!) { createCat(input: $input) { id } }`,
        variables: {
          input: { name: "A", age: 2, breed: "Persian", ownerId: "o1" },
        },
      });
      expect(invalid.errors?.[0]?.extensions?.code).toBe("BAD_USER_INPUT");
      expect(Array.isArray(invalid.errors?.[0]?.extensions?.issues)).toBe(true);

      // PartialType update mutation
      const updated = await server.execute({
        query: `mutation { updateCat(id: "2", input: { age: 4 }) { id name age } }`,
      });
      expect(updated.errors).toBeUndefined();
      expect(updated.data).toEqual({
        updateCat: { id: "2", name: "Milo", age: 4 },
      });

      // Second init with same SDL does not rewrite autoSchemaFile
      const mtimeBefore = statSync(schemaFile).mtimeMs;
      await Bun.sleep(20);
      const app2 = await createApp(AppModule);
      await app2.init();
      const mtimeAfter = statSync(schemaFile).mtimeMs;
      expect(mtimeAfter).toBe(mtimeBefore);
      await app2.close();
    } finally {
      await app.close();
      rmSync(dir, { recursive: true, force: true });
    }
  });
});
