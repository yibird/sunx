import type { GraphQLSchema } from "graphql";
import { buildCodeFirstSchema } from "./code-first.ts";
import { buildSchemaFirstSchema } from "./schema-first.ts";
import { loadGraphQL, type SchemaBuildOptions, type SchemaFirstResolversMap } from "./types.ts";

export { loadGraphQL, type SchemaBuildOptions, type SchemaFirstResolversMap };

/** 根据 `options.mode` 构建 Code-First 或 Schema-First GraphQL Schema。 */
export async function buildGraphQLSchema(
  graphql: typeof import("graphql"),
  options: SchemaBuildOptions,
): Promise<GraphQLSchema> {
  if (options.mode === "schema-first") {
    return buildSchemaFirstSchema(graphql, options);
  }
  return buildCodeFirstSchema(graphql, options);
}
