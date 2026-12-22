import { expect, test } from "bun:test";
import { nativeRoutes } from "../src/server/native-routes.ts";
import type { RouteInfo } from "../src/types.ts";

test("static fast paths preserve order and overlapping dynamic paths stay in JS", () => {
  const paths = [
    "/",
    "/v1/a",
    "/v1/b",
    "/v1/c",
    "/v1/./alias",
    "/v1/a//b",
    "/v1/used/:id",
    "/v1/used/:name",
    "/v1/free/:id",
    "/v1/also/:id",
    "/v1/third/:id",
    "/v1/fourth/:id",
  ];
  const routes = paths.map((path) => ({ info: { method: "GET", path } as RouteInfo }));
  const selected = nativeRoutes(routes);
  expect(selected.map((r) => r.path)).toEqual([
    "/",
    "/v1/a",
    "/v1/b",
    "/v1/c",
    "/v1/free/:id",
    "/v1/also/:id",
    "/v1/third/:id",
    "/v1/fourth/:id",
  ]);
  expect(selected[0]!.names).toEqual([]);
  expect(selected[4]!.names).toEqual(["id"]);
  expect(selected[0]!.names).not.toBe(selected[1]!.names);
});
