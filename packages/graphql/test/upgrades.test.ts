import { describe, expect, it } from "bun:test";
import { createApp, createToken, defineModule, Injectable } from "@sunxjs/core";
import { HttpFactory, HttpModule } from "@sunxjs/http";
import {
  GraphQLConfigurationError,
  GraphQLMiddleware,
  GraphQLModule,
  GraphQLServer,
  Query,
  Resolver,
} from "../index.ts";

const AUTO_MIDDLEWARE = Symbol.for("sunx:http:auto-middleware");

describe("@sunxjs/graphql Stage 1 upgrades", () => {
  it("supports global flag and validates global/autoMount booleans", async () => {
    expect(GraphQLModule.forRoot().global).toBeUndefined();
    expect(GraphQLModule.forRoot({ global: true }).global).toBe(true);
    expect(GraphQLModule.forRootAsync({ global: true, useFactory: () => ({}) }).global).toBe(true);

    expect(() => GraphQLModule.forRoot({ global: "yes" as any })).toThrow(
      GraphQLConfigurationError,
    );
    expect(() => GraphQLModule.forRoot({ autoMount: "no" as any })).toThrow(
      GraphQLConfigurationError,
    );
    expect(() =>
      GraphQLModule.forRootAsync({ autoMount: 1 as any, useFactory: () => ({}) }),
    ).toThrow(GraphQLConfigurationError);

    const READ_PATH = createToken<string>("test:gql-path");
    const Consumer = defineModule({
      name: "GqlConsumer",
      providers: [
        {
          provide: READ_PATH,
          inject: [GraphQLServer] as const,
          useFactory: (server: GraphQLServer) => server.path,
        },
      ],
      exports: [READ_PATH],
    });

    const app = await createApp(
      defineModule({
        name: "GlobalGqlRoot",
        imports: [
          GraphQLModule.forRoot({
            global: true,
            path: "/gql",
            typeDefs: "type Query { ok: Boolean! }",
            resolvers: { Query: { ok: () => true } },
          }),
          Consumer,
        ],
      }),
    );
    try {
      await app.init();
      expect(app.get(READ_PATH)).toBe("/gql");
    } finally {
      await app.close();
    }
  });

  it("auto-mounts GraphQLMiddleware by default and honors autoMount: false", async () => {
    expect(Object.getOwnPropertyDescriptor(GraphQLMiddleware, AUTO_MIDDLEWARE)?.value).toEqual({
      enabled: true,
      order: 200,
    });

    @Injectable()
    @Resolver()
    class PingResolver {
      @Query(String)
      ping(): string {
        return "pong";
      }
    }

    const autoApp = await HttpFactory.create(
      defineModule({
        name: "GqlAutoOn",
        imports: [GraphQLModule.forRoot({ path: "/graphql" }), HttpModule.forRoot()],
        providers: [PingResolver],
      }),
    );
    try {
      const res = await autoApp.inject({
        path: "/graphql",
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ query: "{ ping }" }),
      });
      expect(res.status).toBe(200);
      expect(await res.json()).toEqual({ data: { ping: "pong" } });
    } finally {
      await autoApp.close();
    }

    const manualApp = await HttpFactory.create(
      defineModule({
        name: "GqlAutoOff",
        imports: [
          GraphQLModule.forRoot({ path: "/graphql", autoMount: false }),
          HttpModule.forRoot(),
        ],
        providers: [PingResolver],
      }),
    );
    try {
      expect(
        Object.getOwnPropertyDescriptor(manualApp.get(GraphQLMiddleware), AUTO_MIDDLEWARE)?.value,
      ).toEqual({ enabled: false, order: 200 });

      const res = await manualApp.inject({
        path: "/graphql",
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ query: "{ ping }" }),
      });
      expect(res.status).toBe(404);
    } finally {
      await manualApp.close();
    }
  });

  it("rejects passing resolver classes array to Schema-First resolvers option with clear hint", () => {
    class SampleResolver {}
    expect(() => GraphQLModule.forRoot({ resolvers: [SampleResolver] as never })).toThrow(
      /resolverClasses/,
    );
  });
});
