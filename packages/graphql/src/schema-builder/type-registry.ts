import type {
  GraphQLEnumType,
  GraphQLFieldConfig,
  GraphQLFieldConfigMap,
  GraphQLInputFieldConfigMap,
  GraphQLInputObjectType,
  GraphQLInputType,
  GraphQLInterfaceType,
  GraphQLNamedType,
  GraphQLObjectType,
  GraphQLOutputType,
  GraphQLUnionType,
} from "graphql";
import { GraphQLSchemaError } from "../errors.ts";
import { ensureClassFieldsInitialized } from "../mapped-types.ts";
import {
  getClassTypeMetadata,
  getEnumMeta,
  isGraphQLScalarTypeLike,
  isUnionToken,
} from "../metadata/registry.ts";
import {
  createDateTimeScalar,
  createJSONScalar,
  DateTime,
  Float,
  ID,
  Int,
  JSONObject,
} from "../scalars.ts";
import { unwrapTypeRef, applyNullability, resolveTypeName } from "./type-ref.ts";

/** 每次构建独立维护类型缓存，支持递归字段和延迟解析。 */
export function createTypeRegistry(graphql: typeof import("graphql")) {
  const {
    GraphQLBoolean,
    GraphQLEnumType: EnumType,
    GraphQLFloat,
    GraphQLID,
    GraphQLInputObjectType: InputType,
    GraphQLInt,
    GraphQLInterfaceType: InterfaceType,
    GraphQLObjectType: ObjectType,
    GraphQLString,
    GraphQLUnionType: UnionType,
  } = graphql;

  const dateTimeScalar = createDateTimeScalar(graphql);
  const jsonScalar = createJSONScalar(graphql);

  const objectTypes = new Map<Function, GraphQLObjectType>();
  const inputTypes = new Map<Function, GraphQLInputObjectType>();
  const interfaceTypes = new Map<Function, GraphQLInterfaceType>();
  const enumTypes = new Map<object, GraphQLEnumType>();
  const unionTypes = new Map<object, GraphQLUnionType>();
  const fieldResolversByType = new Map<string, Map<string, GraphQLFieldConfig<any, any>>>();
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

  return {
    objectTypes,
    inputTypes,
    interfaceTypes,
    fieldResolversByType,
    toNamedType,
    buildObjectType,
    buildInputType,
    buildInterfaceType,
  };
}
