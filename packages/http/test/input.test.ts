import { expect, test } from "bun:test";
import {
  Controller,
  defineRouteSchemas,
  Get,
  type InferSchemaOutput,
  type RouteContext,
  type RouteParams,
  type StandardSchemaV1,
} from "../index.ts";

type Assert<T extends true> = T;

const NumberId: StandardSchemaV1<unknown, number> = {
  "~standard": {
    version: 1,
    vendor: "test",
    validate: (value) => ({ value: Number((value as { id?: unknown })?.id) }),
  },
};

const CreateUser: StandardSchemaV1<unknown, { name: string; age: number }> = {
  "~standard": {
    version: 1,
    vendor: "test",
    validate: (value) => ({ value: value as { name: string; age: number } }),
  },
};

const _Query = defineRouteSchemas({ query: NumberId, body: CreateUser });
const Params = defineRouteSchemas({ params: NumberId });

type Typed = RouteContext<typeof _Query, "/users/:id">;
type Raw = RouteContext<"/users/:id/posts/:postId">;

type _Query = Assert<Typed["query"] extends number ? true : false>;
type _Body = Assert<Typed["body"] extends { name: string; age: number } ? true : false>;
type _RawParams = Assert<Raw["params"] extends { id: string; postId: string } ? true : false>;
type _RawQuery = Assert<Raw["query"] extends URLSearchParams ? true : false>;
type _NoBody = Assert<"body" extends keyof Raw ? false : true>;
type _Output = Assert<InferSchemaOutput<typeof NumberId> extends number ? true : false>;

type _Root = Assert<RouteParams<"/"> extends Readonly<Record<string, string>> ? true : false>;
type _Single = Assert<RouteParams<"/users/:id"> extends { id: string } ? true : false>;
type _Wildcard = Assert<RouteParams<"/files/*"> extends { "*": string } ? true : false>;

type UndefSchemas = RouteContext<
  { params: undefined; query: undefined; headers: undefined; body: undefined },
  "/users/:id"
>;
type _UndefParams = Assert<UndefSchemas["params"] extends { id: string } ? true : false>;
type _UndefQuery = Assert<UndefSchemas["query"] extends URLSearchParams ? true : false>;
type _UndefHeaders = Assert<UndefSchemas["headers"] extends Headers ? true : false>;
type _UndefNoBody = Assert<"body" extends keyof UndefSchemas ? false : true>;

test("Input derives validated sources and raw path params from schema literals", () => {
  expect(defineRouteSchemas({ query: NumberId })).toEqual({ query: NumberId });

  const _typeChecks = (typed: Typed, raw: Raw) => {
    const query: number = typed.query;
    const user: { name: string; age: number } = typed.body;
    const id: string = raw.params.id;
    const missing: string = raw.params.postId;
    // @ts-expect-error 未声明 body 的路由没有 body 字段
    void raw.body;
    void query;
    void user;
    void id;
    void missing;
  };
  void _typeChecks;
});

test("route decorators accept schemas directly and infer the handler input", () => {
  @Controller("users")
  class UsersController {
    @Get("/:id", Params)
    find(ctx: RouteContext<typeof Params, "/:id">) {
      const id: number = ctx.params;
      return { id };
    }

    @Get("/:id/raw")
    raw(ctx: RouteContext<"/:id/raw">) {
      const id: string = ctx.params.id;
      return { id };
    }
  }

  expect(typeof UsersController).toBe("function");
});
