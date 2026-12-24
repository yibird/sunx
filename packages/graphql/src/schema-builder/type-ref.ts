import type { GraphQLObjectType } from "graphql";
import { GraphQLSchemaError } from "../errors.ts";
import { getClassTypeMetadata } from "../metadata/registry.ts";
import type { NullableOption, TypeOrFunc } from "../metadata/types.ts";
import { DateTime, Float, ID, Int, JSONObject } from "../scalars.ts";
import { isArray, isFunc, isString } from "@sunxjs/core/internal";

export function unwrapTypeRef(ref: TypeOrFunc): { value: unknown; listDepth: number } {
  let raw = isFunc(ref) ? tryCallTypeFunc(ref) : ref;
  let listDepth = 0;
  while (isArray(raw)) {
    if (raw.length !== 1) {
      throw new GraphQLSchemaError(
        `List type annotation must contain exactly one element (received length ${raw.length}).`,
      );
    }
    listDepth++;
    raw = isFunc(raw[0]) ? tryCallTypeFunc(raw[0]) : raw[0];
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

export function tryCallTypeFunc(fn: Function): unknown {
  if (isClassConstructor(fn)) return fn;
  return (fn as () => unknown)();
}

export function applyNullability(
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

export function resolveTypeName(
  typeResult: unknown,
  fallbackObjectTypes: Map<Function, GraphQLObjectType>,
): string | null | undefined {
  if (isString(typeResult)) return typeResult;
  if (isFunc(typeResult)) {
    return fallbackObjectTypes.get(typeResult)?.name ?? typeResult.name;
  }
  return typeResult as null | undefined;
}
