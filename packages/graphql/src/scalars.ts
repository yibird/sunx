import type { GraphQLScalarType, ValueNode } from "graphql";
import { isDate, isNumber, isString } from "@sunxjs/core/internal";

/**
 * GraphQL 内建标量占位符，用于 Code-First 装饰器声明字段/参数类型。
 * （标准 TS 装饰器不保留运行时类型元数据，因此需显式指定标量。）
 */
export class ID {}
export class Int {}
export class Float {}
export class DateTime {}
export class JSONObject {}

export type GraphQLScalarToken =
  | typeof String
  | typeof Number
  | typeof Boolean
  | typeof Date
  | typeof ID
  | typeof Int
  | typeof Float
  | typeof DateTime
  | typeof JSONObject;

function parseJsonLiteral(graphql: typeof import("graphql"), ast: ValueNode): unknown {
  const { Kind } = graphql;
  switch (ast.kind) {
    case Kind.STRING:
    case Kind.BOOLEAN:
      return ast.value;
    case Kind.INT:
    case Kind.FLOAT:
      return Number(ast.value);
    case Kind.OBJECT: {
      const value: Record<string, unknown> = Object.create(null);
      for (const field of ast.fields) {
        value[field.name.value] = parseJsonLiteral(graphql, field.value);
      }
      return value;
    }
    case Kind.LIST:
      return ast.values.map((n) => parseJsonLiteral(graphql, n));
    case Kind.NULL:
      return null;
    default:
      return undefined;
  }
}

/** 使用当前应用的 `graphql` 实例创建 `DateTime` (ISO 8601) 标量。 */
export function createDateTimeScalar(graphql: typeof import("graphql")): GraphQLScalarType {
  const { GraphQLScalarType: Scalar, GraphQLError, Kind } = graphql;
  return new Scalar({
    name: "DateTime",
    description: "An ISO 8601 date-time string serialized from a Date instance.",
    serialize(value: unknown): string {
      if (isDate(value)) {
        if (Number.isNaN(value.getTime())) {
          throw new GraphQLError("DateTime cannot represent an invalid Date instance.");
        }
        return value.toISOString();
      }
      if (isString(value)) {
        const parsed = new Date(value);
        if (Number.isNaN(parsed.getTime())) {
          throw new GraphQLError(`DateTime cannot represent invalid date string: ${value}`);
        }
        return parsed.toISOString();
      }
      if (isNumber(value)) {
        const parsed = new Date(value);
        if (Number.isNaN(parsed.getTime())) {
          throw new GraphQLError(`DateTime cannot represent invalid timestamp: ${value}`);
        }
        return parsed.toISOString();
      }
      throw new GraphQLError("DateTime can only serialize Date, ISO string, or timestamp values.");
    },
    parseValue(value: unknown): Date {
      if (isDate(value)) {
        if (Number.isNaN(value.getTime())) {
          throw new GraphQLError("DateTime cannot represent an invalid Date value.");
        }
        return value;
      }
      if (!isString(value) && !isNumber(value)) {
        throw new GraphQLError("DateTime cannot represent non-string value.");
      }
      const parsed = new Date(value);
      if (Number.isNaN(parsed.getTime())) {
        throw new GraphQLError(`DateTime cannot parse invalid date value: ${String(value)}`);
      }
      return parsed;
    },
    parseLiteral(ast: ValueNode): Date {
      if (ast.kind !== Kind.STRING && ast.kind !== Kind.INT) {
        throw new GraphQLError("DateTime can only parse string or integer literals.");
      }
      const raw = ast.kind === Kind.INT ? Number(ast.value) : ast.value;
      const parsed = new Date(raw);
      if (Number.isNaN(parsed.getTime())) {
        throw new GraphQLError(`DateTime cannot parse invalid date literal.`);
      }
      return parsed;
    },
  });
}

/** 使用当前应用的 `graphql` 实例创建 `JSON` 标量。 */
export function createJSONScalar(graphql: typeof import("graphql")): GraphQLScalarType {
  const { GraphQLScalarType: Scalar } = graphql;
  return new Scalar({
    name: "JSON",
    description: "Arbitrary JSON value.",
    serialize: (value: unknown) => value,
    parseValue: (value: unknown) => value,
    parseLiteral: (ast: ValueNode) => parseJsonLiteral(graphql, ast),
  });
}
