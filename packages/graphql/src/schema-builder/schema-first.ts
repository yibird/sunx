import { readFileSync } from "node:fs";
import type {
  GraphQLInterfaceType,
  GraphQLObjectType,
  GraphQLScalarType,
  GraphQLSchema,
  GraphQLUnionType,
} from "graphql";
import { GraphQLSchemaError } from "../errors.ts";
import {
  getResolverClassMetadata,
  getResolverMethods,
  isGraphQLScalarTypeLike,
} from "../metadata/registry.ts";
import { createWrappedResolver, wrapSubscriptionField } from "./resolver-wrapper.ts";
import type { SchemaBuildOptions } from "./types.ts";

/** 构建 Schema-First GraphQL Schema（合并 `typeDefs` 与 `typePaths` SDL，并按名绑定 Resolver）。 */
export async function buildSchemaFirstSchema(
  graphql: typeof import("graphql"),
  options: SchemaBuildOptions,
): Promise<GraphQLSchema> {
  const { buildASTSchema, concatAST, lexicographicSortSchema, parse, validateSchema } = graphql;
  const sdlParts: string[] = [];

  if (options.typeDefs) {
    if (typeof options.typeDefs === "string") {
      sdlParts.push(options.typeDefs);
    } else {
      sdlParts.push(...options.typeDefs);
    }
  }

  if (options.typePaths && options.typePaths.length > 0) {
    const matchedFiles = new Set<string>();
    for (const pattern of options.typePaths) {
      const glob = new Bun.Glob(pattern);
      let count = 0;
      for await (const file of glob.scan({ cwd: process.cwd(), absolute: true })) {
        matchedFiles.add(file);
        count++;
      }
      if (count === 0) {
        throw new GraphQLSchemaError(
          `typePaths pattern "${pattern}" matched no GraphQL SDL files.`,
        );
      }
    }
    const sorted = [...matchedFiles].sort();
    for (const file of sorted) {
      sdlParts.push(readFileSync(file, "utf8"));
    }
  }

  if (sdlParts.length === 0) {
    throw new GraphQLSchemaError(
      "Schema-first mode requires at least one SDL string in typeDefs or file in typePaths.",
    );
  }

  const asts = sdlParts.map((sdl) => parse(sdl));
  const mergedAst = asts.length === 1 ? asts[0]! : concatAST(asts);
  let schema = buildASTSchema(mergedAst, { assumeValidSDL: false });

  // 1. 绑定 resolvers map（Scalar, __resolveType, __isTypeOf, plain field resolvers）
  if (options.resolvers) {
    for (const [typeName, entry] of Object.entries(options.resolvers)) {
      const gqlType = schema.getType(typeName);
      if (!gqlType) {
        throw new GraphQLSchemaError(
          `Resolver entry "${typeName}" does not match any type in the SDL schema.`,
        );
      }
      if (isGraphQLScalarTypeLike(entry)) {
        const scalar = gqlType as GraphQLScalarType & Record<string, unknown>;
        const src = entry as GraphQLScalarType & Record<string, unknown>;
        scalar.serialize = entry.serialize.bind(entry);
        scalar.parseValue = entry.parseValue.bind(entry);
        scalar.parseLiteral = entry.parseLiteral.bind(entry);
        // graphql-js 17 执行路径使用 coerce* 方法
        for (const method of [
          "coerceOutputValue",
          "coerceInputValue",
          "coerceInputLiteral",
          "valueToLiteral",
        ] as const) {
          if (typeof src[method] === "function") {
            scalar[method] = (src[method] as Function).bind(entry);
          }
        }
        if (entry.description) scalar.description = entry.description;
        if (entry.specifiedByURL) scalar.specifiedByURL = entry.specifiedByURL;
        continue;
      }
      if (typeof entry === "object" && entry !== null) {
        if ("__resolveType" in entry && typeof entry.__resolveType === "function") {
          const resolverFn = entry.__resolveType;
          (gqlType as GraphQLInterfaceType | GraphQLUnionType).resolveType = async (
            value,
            context,
            info,
          ) => (await resolverFn(value, context, info)) ?? undefined;
        }
        if ("__isTypeOf" in entry && typeof entry.__isTypeOf === "function") {
          (gqlType as GraphQLObjectType).isTypeOf = entry.__isTypeOf;
        }
        if (graphql.isObjectType(gqlType) || graphql.isInterfaceType(gqlType)) {
          const fields = gqlType.getFields();
          for (const [fName, fVal] of Object.entries(entry)) {
            if (fName === "__resolveType" || fName === "__isTypeOf") continue;
            const field = fields[fName];
            if (!field) {
              throw new GraphQLSchemaError(
                `Resolver field "${typeName}.${fName}" does not exist in the SDL schema.`,
              );
            }
            if (typeof fVal === "function") {
              field.resolve = fVal as any;
            } else if (typeof fVal === "object" && fVal !== null) {
              const obj = fVal as { resolve?: any; subscribe?: any };
              if (typeof obj.resolve === "function") field.resolve = obj.resolve;
              if (typeof obj.subscribe === "function") field.subscribe = obj.subscribe;
            }
          }
        }
      }
    }
  }

  // 2. 绑定 @Resolver() 类方法并严格校验 SDL 字段存在
  for (const { ctor, instance } of options.resolverInstances) {
    const rMeta = getResolverClassMetadata(ctor);
    if (!rMeta) continue;
    const targetName =
      typeof rMeta.targetType === "string"
        ? rMeta.targetType
        : typeof rMeta.targetType === "function"
          ? rMeta.targetType.name
          : undefined;
    const methods = getResolverMethods(ctor);

    for (const method of methods) {
      if (method.kind === "query" || method.kind === "mutation" || method.kind === "subscription") {
        const rootType =
          method.kind === "query"
            ? schema.getQueryType()
            : method.kind === "mutation"
              ? schema.getMutationType()
              : schema.getSubscriptionType();
        if (!rootType) {
          throw new GraphQLSchemaError(
            `@${method.kind}("${method.fieldName}") on "${ctor.name}" has no matching root ${method.kind} type in SDL.`,
          );
        }
        const field = rootType.getFields()[method.fieldName];
        if (!field) {
          throw new GraphQLSchemaError(
            `@${method.kind}("${method.fieldName}") on "${ctor.name}" does not exist on SDL type "${rootType.name}".`,
          );
        }
        if (method.kind === "subscription") {
          const sub = wrapSubscriptionField(
            graphql,
            instance,
            ctor,
            method,
            options.globalGuards ?? [],
            options.globalInterceptors ?? [],
            options.resolveProvider,
          );
          field.subscribe = sub.subscribe;
          field.resolve = sub.resolve;
        } else {
          field.resolve = createWrappedResolver(
            graphql,
            instance,
            ctor,
            method,
            rootType.name,
            options.globalGuards ?? [],
            options.globalInterceptors ?? [],
            options.resolveProvider,
          );
        }
      } else if (method.kind === "resolveField") {
        if (!targetName) {
          throw new GraphQLSchemaError(
            `@ResolveField("${method.fieldName}") on "${ctor.name}" requires @Resolver("TypeName").`,
          );
        }
        const targetType = schema.getType(targetName);
        if (
          !targetType ||
          (!graphql.isObjectType(targetType) && !graphql.isInterfaceType(targetType))
        ) {
          throw new GraphQLSchemaError(
            `@Resolver("${targetName}") on "${ctor.name}" does not match an object type in SDL.`,
          );
        }
        const field = targetType.getFields()[method.fieldName];
        if (!field) {
          throw new GraphQLSchemaError(
            `@ResolveField("${method.fieldName}") on "${ctor.name}" does not exist on SDL type "${targetName}".`,
          );
        }
        field.resolve = createWrappedResolver(
          graphql,
          instance,
          ctor,
          method,
          targetName,
          options.globalGuards ?? [],
          options.globalInterceptors ?? [],
          options.resolveProvider,
        );
      }
    }
  }

  if (options.sortSchema) {
    schema = lexicographicSortSchema(schema);
  }
  if (options.transformSchema) {
    schema = options.transformSchema(schema);
  }

  const errors = validateSchema(schema);
  if (errors.length > 0) {
    throw new GraphQLSchemaError(
      `Invalid GraphQL schema:\n${errors.map((e) => `  - ${e.message}`).join("\n")}`,
    );
  }

  return schema;
}
