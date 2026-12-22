import { existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { dirname, resolve } from "node:path";
import type {
  GraphQLArgumentConfig,
  GraphQLFieldConfig,
  GraphQLFieldConfigArgumentMap,
  GraphQLFieldConfigMap,
  GraphQLInputType,
  GraphQLNamedType,
  GraphQLOutputType,
  GraphQLSchema,
} from "graphql";
import { GraphQLSchemaError } from "../errors.ts";
import { ensureClassFieldsInitialized } from "../mapped-types.ts";
import {
  getClassTypeMetadata,
  getResolverClassMetadata,
  getResolverMethods,
} from "../metadata/registry.ts";
import type { ParamDescriptor } from "../metadata/types.ts";
import { createTypeRegistry } from "./type-registry.ts";
import { createWrappedResolver, wrapSubscriptionField } from "./resolver-wrapper.ts";
import type { SchemaBuildOptions } from "./types.ts";
import { unwrapTypeRef, tryCallTypeFunc, applyNullability } from "./type-ref.ts";

function writeSchemaFileIfChanged(filePath: string, sdl: string): void {
  const resolved = resolve(process.cwd(), filePath);
  if (existsSync(resolved)) {
    const current = readFileSync(resolved, "utf8");
    if (current === sdl) return;
  }
  mkdirSync(dirname(resolved), { recursive: true });
  writeFileSync(resolved, sdl, "utf8");
}

/** 构建 Code-First GraphQL Schema。 */
export function buildCodeFirstSchema(
  graphql: typeof import("graphql"),
  options: SchemaBuildOptions,
): GraphQLSchema {
  const {
    GraphQLObjectType: ObjectType,
    GraphQLSchema: Schema,
    lexicographicSortSchema,
    printSchema,
    validateSchema,
  } = graphql;
  const {
    objectTypes,
    inputTypes,
    interfaceTypes,
    fieldResolversByType,
    toNamedType,
    buildObjectType,
    buildInputType,
    buildInterfaceType,
  } = createTypeRegistry(graphql);
  const rootQueryFields: GraphQLFieldConfigMap<any, any> = {};
  const rootMutationFields: GraphQLFieldConfigMap<any, any> = {};
  const rootSubscriptionFields: GraphQLFieldConfigMap<any, any> = {};
  const buildArgsConfig = (params: readonly ParamDescriptor[]): GraphQLFieldConfigArgumentMap => {
    const args: GraphQLFieldConfigArgumentMap = {};
    for (const p of params) {
      if (p.kind === "arg") {
        if (p.typeRef === undefined) {
          throw new GraphQLSchemaError(
            `Code-first @Args("${p.name}") requires a type argument (e.g. @Args("${p.name}", () => ID)).`,
          );
        }
        const { value, listDepth } = unwrapTypeRef(p.typeRef);
        const named = toNamedType(value);
        const cfg: GraphQLArgumentConfig = {
          type: applyNullability(graphql, named, listDepth, p.options.nullable) as GraphQLInputType,
          description: p.options.description,
          ...(p.options.defaultValue !== undefined ? { defaultValue: p.options.defaultValue } : {}),
        };
        args[p.name] = cfg;
      } else if (p.kind === "args" && p.typeRef) {
        const { value } = unwrapTypeRef(p.typeRef);
        if (typeof value === "function") {
          const meta = getClassTypeMetadata(value);
          if (meta?.kind === "args") {
            const fields = ensureClassFieldsInitialized(value);
            for (const [, f] of fields) {
              const inner = unwrapTypeRef(f.typeRef);
              const named = toNamedType(inner.value);
              args[f.name] = {
                type: applyNullability(
                  graphql,
                  named,
                  inner.listDepth,
                  f.nullable,
                ) as GraphQLInputType,
                description: f.description,
                ...(f.defaultValue !== undefined ? { defaultValue: f.defaultValue } : {}),
              };
            }
          } else {
            const named = toNamedType(value);
            args.input = {
              type: applyNullability(graphql, named, 0, false) as GraphQLInputType,
            };
          }
        }
      }
    }
    return args;
  };

  // 注册所有 Resolver 方法
  for (const { ctor, instance } of options.resolverInstances) {
    const rMeta = getResolverClassMetadata(ctor);
    if (!rMeta) continue;
    const methods = getResolverMethods(ctor);
    let targetObjectName: string | undefined;
    if (rMeta.targetType) {
      const resolvedTarget =
        typeof rMeta.targetType === "function"
          ? tryCallTypeFunc(rMeta.targetType)
          : rMeta.targetType;
      if (typeof resolvedTarget === "string") {
        targetObjectName = resolvedTarget;
      } else if (typeof resolvedTarget === "function") {
        const tMeta = getClassTypeMetadata(resolvedTarget);
        if (tMeta?.kind === "object") {
          buildObjectType(resolvedTarget);
          targetObjectName = tMeta.name;
        }
      }
    }

    for (const method of methods) {
      if (method.kind === "resolveField") {
        if (!targetObjectName) {
          throw new GraphQLSchemaError(
            `@ResolveField("${method.fieldName}") on "${ctor.name}" requires @Resolver(() => TargetType).`,
          );
        }
        const { value, listDepth } = unwrapTypeRef(method.typeRef);
        const named = toNamedType(value);
        const fieldCfg: GraphQLFieldConfig<any, any> = {
          type: applyNullability(
            graphql,
            named,
            listDepth,
            method.options.nullable,
          ) as GraphQLOutputType,
          args: buildArgsConfig(method.params),
          description: method.options.description,
          deprecationReason: method.options.deprecationReason,
          extensions:
            method.options.complexity !== undefined
              ? { complexity: method.options.complexity }
              : undefined,
          resolve: createWrappedResolver(
            graphql,
            instance,
            ctor,
            method,
            targetObjectName,
            options.globalGuards ?? [],
            options.globalInterceptors ?? [],
            options.resolveProvider,
          ),
        };
        let map = fieldResolversByType.get(targetObjectName);
        if (!map) {
          map = new Map();
          fieldResolversByType.set(targetObjectName, map);
        }
        map.set(method.fieldName, fieldCfg);
        continue;
      }

      if (method.typeRef === undefined) {
        throw new GraphQLSchemaError(
          `Code-first @${method.kind}("${method.fieldName}") on "${ctor.name}" requires a return type.`,
        );
      }
      const { value, listDepth } = unwrapTypeRef(method.typeRef);
      const named = toNamedType(value);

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
        rootSubscriptionFields[method.fieldName] = {
          type: applyNullability(
            graphql,
            named,
            listDepth,
            method.options.nullable,
          ) as GraphQLOutputType,
          args: buildArgsConfig(method.params),
          description: method.options.description,
          deprecationReason: method.options.deprecationReason,
          extensions:
            method.options.complexity !== undefined
              ? { complexity: method.options.complexity }
              : undefined,
          subscribe: sub.subscribe,
          resolve: sub.resolve,
        };
      } else {
        const bucket = method.kind === "query" ? rootQueryFields : rootMutationFields;
        const parentName = method.kind === "query" ? "Query" : "Mutation";
        bucket[method.fieldName] = {
          type: applyNullability(
            graphql,
            named,
            listDepth,
            method.options.nullable,
          ) as GraphQLOutputType,
          args: buildArgsConfig(method.params),
          description: method.options.description,
          deprecationReason: method.options.deprecationReason,
          extensions:
            method.options.complexity !== undefined
              ? { complexity: method.options.complexity }
              : undefined,
          resolve: createWrappedResolver(
            graphql,
            instance,
            ctor,
            method,
            parentName,
            options.globalGuards ?? [],
            options.globalInterceptors ?? [],
            options.resolveProvider,
          ),
        };
      }
    }
  }

  // 注册孤立类型（orphanedTypes）
  for (const orphan of options.orphanedTypes ?? []) {
    const meta = getClassTypeMetadata(orphan);
    if (meta?.kind === "object") buildObjectType(orphan);
    else if (meta?.kind === "interface") buildInterfaceType(orphan);
    else if (meta?.kind === "input") buildInputType(orphan);
  }

  const extraTypes: GraphQLNamedType[] = [
    ...objectTypes.values(),
    ...interfaceTypes.values(),
    ...inputTypes.values(),
  ];

  let schema = new Schema({
    query:
      Object.keys(rootQueryFields).length > 0
        ? new ObjectType({ name: "Query", fields: rootQueryFields })
        : undefined,
    mutation:
      Object.keys(rootMutationFields).length > 0
        ? new ObjectType({ name: "Mutation", fields: rootMutationFields })
        : undefined,
    subscription:
      Object.keys(rootSubscriptionFields).length > 0
        ? new ObjectType({ name: "Subscription", fields: rootSubscriptionFields })
        : undefined,
    types: extraTypes,
  });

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

  if (options.autoSchemaFile) {
    const filePath =
      typeof options.autoSchemaFile === "string" ? options.autoSchemaFile : "schema.gql";
    writeSchemaFileIfChanged(filePath, `${printSchema(schema)}\n`);
  }

  return schema;
}
