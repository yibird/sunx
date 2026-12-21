import { existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { dirname, resolve } from "node:path";
import type {
  GraphQLArgumentConfig,
  GraphQLEnumType,
  GraphQLFieldConfig,
  GraphQLFieldConfigArgumentMap,
  GraphQLFieldConfigMap,
  GraphQLInputFieldConfigMap,
  GraphQLInputObjectType,
  GraphQLInputType,
  GraphQLInterfaceType,
  GraphQLNamedType,
  GraphQLObjectType,
  GraphQLOutputType,
  GraphQLSchema,
  GraphQLUnionType,
} from "graphql";
import { GraphQLSchemaError } from "../errors.ts";
import { ensureClassFieldsInitialized } from "../mapped-types.ts";
import {
  getClassTypeMetadata,
  getEnumMeta,
  getResolverClassMetadata,
  getResolverMethods,
  isGraphQLScalarTypeLike,
  isUnionToken,
  type NullableOption,
  type ParamDescriptor,
  type TypeOrFunc,
} from "../metadata.ts";
import {
  createDateTimeScalar,
  createJSONScalar,
  DateTime,
  Float,
  ID,
  Int,
  JSONObject,
} from "../scalars.ts";
import { createWrappedResolver, wrapSubscriptionField } from "./resolver-wrapper.ts";
import type { SchemaBuildOptions } from "./types.ts";

function unwrapTypeRef(ref: TypeOrFunc): { value: unknown; listDepth: number } {
  let raw = typeof ref === "function" ? tryCallTypeFunc(ref) : ref;
  let listDepth = 0;
  while (Array.isArray(raw)) {
    if (raw.length !== 1) {
      throw new GraphQLSchemaError(
        `List type annotation must contain exactly one element (received length ${raw.length}).`,
      );
    }
    listDepth++;
    raw = typeof raw[0] === "function" ? tryCallTypeFunc(raw[0]) : raw[0];
  }
  return { value: raw, listDepth };
}

function isClassConstructor(fn: Function): boolean {
  const src = Function.prototype.toString.call(fn);
  if (src.startsWith("class ")) return true;
  // Built-in constructors & scalars
  if (
    fn === String ||
    fn === Number ||
    fn === Boolean ||
    fn === Date ||
    fn === ID ||
    fn === Int ||
    fn === Float ||
    fn === DateTime ||
    fn === JSONObject
  ) {
    return true;
  }
  // Decorated class or class compiled with constructor metadata
  return Boolean(getClassTypeMetadata(fn));
}

function tryCallTypeFunc(fn: Function): unknown {
  if (isClassConstructor(fn)) return fn;
  return (fn as () => unknown)();
}

function applyNullability(
  graphql: typeof import("graphql"),
  namedType: any,
  listDepth: number,
  nullable?: NullableOption,
): any {
  const { GraphQLList, GraphQLNonNull } = graphql;
  if (listDepth === 0) {
    return nullable === true ? namedType : new GraphQLNonNull(namedType);
  }
  let current = namedType;
  const itemsNullable = nullable === "items" || nullable === "itemsAndList";
  const listNullable = nullable === true || nullable === "itemsAndList";
  for (let i = 0; i < listDepth; i++) {
    const inner = i === 0 && itemsNullable ? current : new GraphQLNonNull(current);
    current = new GraphQLList(inner);
  }
  return listNullable ? current : new GraphQLNonNull(current);
}

function writeSchemaFileIfChanged(filePath: string, sdl: string): void {
  const resolved = resolve(process.cwd(), filePath);
  if (existsSync(resolved)) {
    const current = readFileSync(resolved, "utf8");
    if (current === sdl) return;
  }
  mkdirSync(dirname(resolved), { recursive: true });
  writeFileSync(resolved, sdl, "utf8");
}

function resolveTypeName(
  typeResult: unknown,
  fallbackObjectTypes: Map<Function, GraphQLObjectType>,
): string | null | undefined {
  if (typeof typeResult === "string") return typeResult;
  if (typeof typeResult === "function") {
    return fallbackObjectTypes.get(typeResult)?.name ?? typeResult.name;
  }
  return typeResult as null | undefined;
}

/** 构建 Code-First GraphQL Schema。 */
export function buildCodeFirstSchema(
  graphql: typeof import("graphql"),
  options: SchemaBuildOptions,
): GraphQLSchema {
  const {
    GraphQLBoolean,
    GraphQLEnumType: EnumType,
    GraphQLFloat,
    GraphQLID,
    GraphQLInputObjectType: InputType,
    GraphQLInt,
    GraphQLInterfaceType: InterfaceType,
    GraphQLObjectType: ObjectType,
    GraphQLSchema: Schema,
    GraphQLString,
    GraphQLUnionType: UnionType,
    lexicographicSortSchema,
    printSchema,
    validateSchema,
  } = graphql;

  const dateTimeScalar = createDateTimeScalar(graphql);
  const jsonScalar = createJSONScalar(graphql);

  const objectTypes = new Map<Function, GraphQLObjectType>();
  const inputTypes = new Map<Function, GraphQLInputObjectType>();
  const interfaceTypes = new Map<Function, GraphQLInterfaceType>();
  const enumTypes = new Map<object, GraphQLEnumType>();
  const unionTypes = new Map<object, GraphQLUnionType>();
  const fieldResolversByType = new Map<string, Map<string, GraphQLFieldConfig<any, any>>>();
  const rootQueryFields: GraphQLFieldConfigMap<any, any> = {};
  const rootMutationFields: GraphQLFieldConfigMap<any, any> = {};
  const rootSubscriptionFields: GraphQLFieldConfigMap<any, any> = {};
  const interfaceImplementors = new Map<Function, Set<Function>>();
  const allDiscoveredObjects = new Set<Function>();

  const toNamedType = (raw: unknown): GraphQLNamedType => {
    if (raw === String) return GraphQLString;
    if (raw === Boolean) return GraphQLBoolean;
    if (raw === Number || raw === Float) return GraphQLFloat;
    if (raw === Int) return GraphQLInt;
    if (raw === ID) return GraphQLID;
    if (raw === Date || raw === DateTime) return dateTimeScalar;
    if (raw === JSONObject) return jsonScalar;
    if (isGraphQLScalarTypeLike(raw)) return raw;

    const enumMeta = getEnumMeta(raw);
    if (enumMeta) {
      let existing = enumTypes.get(enumMeta.enumObject);
      if (!existing) {
        const values: Record<
          string,
          { value: string | number; description?: string; deprecationReason?: string }
        > = {};
        for (const [k, v] of Object.entries(enumMeta.enumObject)) {
          // 跳过 TypeScript 数字枚举反向映射键
          if (
            typeof v === "string" &&
            typeof enumMeta.enumObject[v] === "number" &&
            /^\d+$/.test(k)
          ) {
            continue;
          }
          const extra = enumMeta.valuesMap?.[k];
          values[k] = {
            value: v,
            ...(extra?.description ? { description: extra.description } : {}),
            ...(extra?.deprecationReason ? { deprecationReason: extra.deprecationReason } : {}),
          };
        }
        existing = new EnumType({
          name: enumMeta.name,
          description: enumMeta.description,
          values,
        });
        enumTypes.set(enumMeta.enumObject, existing);
      }
      return existing;
    }

    if (isUnionToken(raw)) {
      let existing = unionTypes.get(raw);
      if (!existing) {
        existing = new UnionType({
          name: raw.name,
          description: raw.description,
          types: () => raw.types().map((t) => buildObjectType(t)),
          resolveType: raw.resolveType
            ? async (value, ctx, info) => {
                const res = await raw.resolveType!(value, ctx, info);
                return resolveTypeName(res, objectTypes) ?? undefined;
              }
            : (value) => {
                if (value && typeof value === "object") {
                  if (typeof (value as { __typename?: unknown }).__typename === "string") {
                    return (value as { __typename: string }).__typename;
                  }
                  const ctor = value.constructor as Function;
                  const match = objectTypes.get(ctor);
                  if (match) return match.name;
                }
                return undefined;
              },
        });
        unionTypes.set(raw, existing);
      }
      return existing;
    }

    if (typeof raw === "function") {
      const meta = getClassTypeMetadata(raw);
      if (meta?.kind === "input") return buildInputType(raw);
      if (meta?.kind === "interface") return buildInterfaceType(raw);
      if (meta?.kind === "object") return buildObjectType(raw);
      throw new GraphQLSchemaError(
        `Class "${raw.name || "<anonymous>"}" is referenced in a GraphQL field/arg but is not decorated with @ObjectType, @InputType, or @InterfaceType.`,
      );
    }

    throw new GraphQLSchemaError(`Unsupported GraphQL type reference: ${String(raw)}.`);
  };

  const buildInputType = (ctor: Function): GraphQLInputObjectType => {
    const existing = inputTypes.get(ctor);
    if (existing) return existing;
    const meta = getClassTypeMetadata(ctor);
    if (!meta || meta.kind !== "input") {
      throw new GraphQLSchemaError(`Class "${ctor.name}" must be decorated with @InputType().`);
    }
    const inputType = new InputType({
      name: meta.name,
      description: meta.description,
      fields: (): GraphQLInputFieldConfigMap => {
        const result: GraphQLInputFieldConfigMap = {};
        const fields = ensureClassFieldsInitialized(ctor);
        for (const [, f] of fields) {
          const { value, listDepth } = unwrapTypeRef(f.typeRef);
          const named = toNamedType(value);
          result[f.name] = {
            type: applyNullability(graphql, named, listDepth, f.nullable) as GraphQLInputType,
            description: f.description,
            ...(f.defaultValue !== undefined ? { defaultValue: f.defaultValue } : {}),
            ...(f.deprecationReason ? { deprecationReason: f.deprecationReason } : {}),
          };
        }
        return result;
      },
    });
    inputTypes.set(ctor, inputType);
    return inputType;
  };

  const collectImplementedInterfaces = (ctor: Function): Function[] => {
    const meta = getClassTypeMetadata(ctor);
    const out: Function[] = [];
    const seen = new Set<Function>();
    const add = (iface: Function) => {
      if (seen.has(iface)) return;
      seen.add(iface);
      out.push(iface);
      let set = interfaceImplementors.get(iface);
      if (!set) {
        set = new Set();
        interfaceImplementors.set(iface, set);
      }
      set.add(ctor);
    };
    if (meta?.implements) {
      const list = typeof meta.implements === "function" ? meta.implements() : meta.implements;
      for (const i of list) add(i);
    }
    let parent = Object.getPrototypeOf(ctor) as Function | null;
    while (parent && parent !== Function.prototype && parent !== Object) {
      const pMeta = getClassTypeMetadata(parent);
      if (pMeta?.kind === "interface") add(parent);
      parent = Object.getPrototypeOf(parent) as Function | null;
    }
    return out;
  };

  const buildInterfaceType = (ctor: Function): GraphQLInterfaceType => {
    const existing = interfaceTypes.get(ctor);
    if (existing) return existing;
    const meta = getClassTypeMetadata(ctor);
    if (!meta || meta.kind !== "interface") {
      throw new GraphQLSchemaError(`Class "${ctor.name}" must be decorated with @InterfaceType().`);
    }
    const ifaceType = new InterfaceType({
      name: meta.name,
      description: meta.description,
      resolveType: meta.resolveType
        ? async (value, ctx, info) => {
            const res = await meta.resolveType!(value, ctx, info);
            return resolveTypeName(res, objectTypes) ?? undefined;
          }
        : (value) => {
            if (value && typeof value === "object") {
              if (typeof (value as { __typename?: unknown }).__typename === "string") {
                return (value as { __typename: string }).__typename;
              }
              const match = objectTypes.get(value.constructor as Function);
              if (match) return match.name;
            }
            return undefined;
          },
      fields: (): GraphQLFieldConfigMap<any, any> => {
        const result: GraphQLFieldConfigMap<any, any> = {};
        const fields = ensureClassFieldsInitialized(ctor);
        for (const [, f] of fields) {
          const { value, listDepth } = unwrapTypeRef(f.typeRef);
          const named = toNamedType(value);
          result[f.name] = {
            type: applyNullability(graphql, named, listDepth, f.nullable) as GraphQLOutputType,
            description: f.description,
            deprecationReason: f.deprecationReason,
            extensions: f.complexity !== undefined ? { complexity: f.complexity } : undefined,
          };
        }
        return result;
      },
    });
    interfaceTypes.set(ctor, ifaceType);
    return ifaceType;
  };

  const buildObjectType = (ctor: Function): GraphQLObjectType => {
    const existing = objectTypes.get(ctor);
    if (existing) return existing;
    const meta = getClassTypeMetadata(ctor);
    if (!meta || meta.kind !== "object") {
      throw new GraphQLSchemaError(`Class "${ctor.name}" must be decorated with @ObjectType().`);
    }
    allDiscoveredObjects.add(ctor);
    const ifaces = collectImplementedInterfaces(ctor);

    const objType = new ObjectType({
      name: meta.name,
      description: meta.description,
      interfaces: () => ifaces.map((i) => buildInterfaceType(i)),
      fields: (): GraphQLFieldConfigMap<any, any> => {
        const result: GraphQLFieldConfigMap<any, any> = {};
        const fields = ensureClassFieldsInitialized(ctor);
        for (const [, f] of fields) {
          const { value, listDepth } = unwrapTypeRef(f.typeRef);
          const named = toNamedType(value);
          result[f.name] = {
            type: applyNullability(graphql, named, listDepth, f.nullable) as GraphQLOutputType,
            description: f.description,
            deprecationReason: f.deprecationReason,
            extensions: f.complexity !== undefined ? { complexity: f.complexity } : undefined,
          };
        }
        const attached = fieldResolversByType.get(meta.name);
        if (attached) {
          for (const [fName, fCfg] of attached) {
            result[fName] = fCfg;
          }
        }
        return result;
      },
    });
    objectTypes.set(ctor, objType);
    return objType;
  };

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
