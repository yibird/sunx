import { GraphQLSchemaError } from "../errors.ts";
import {
  setResolverClassMetadata,
  stageResolverMethod,
  shouldRecordForInstance,
} from "../metadata/registry.ts";
import type {
  FieldOptions,
  SubscriptionOptions,
  TypeConstructor,
  TypeOrFunc,
} from "../metadata/types.ts";
import { isString } from "@sunxjs/core/internal";

/** 声明 GraphQL Resolver 类。可传入目标类型（Code-First）或类型名（Schema-First）。 */
export function Resolver(ofType?: TypeOrFunc) {
  return <T extends TypeConstructor>(target: T, context: ClassDecoratorContext<T>): void => {
    if (context.kind !== "class") {
      throw new GraphQLSchemaError("@Resolver can only decorate a class.");
    }
    setResolverClassMetadata(target, { targetType: ofType });
  };
}

function createRootMethodDecorator(
  kind: "query" | "mutation" | "subscription" | "resolveField",
  typeOrName?: TypeOrFunc,
  options: FieldOptions & SubscriptionOptions = {},
) {
  return (_value: unknown, context: ClassMethodDecoratorContext): void => {
    if (context.kind !== "method") {
      throw new GraphQLSchemaError(`@${kind} can only decorate a class method.`);
    }
    const methodName = String(context.name);
    let fieldName = options.name ?? methodName;
    let typeRef: TypeOrFunc | undefined = typeOrName;
    if (isString(typeOrName)) {
      fieldName = typeOrName;
      typeRef = undefined;
    }
    context.addInitializer(function (this: unknown) {
      if (!this || typeof this !== "object") return;
      const proto = Object.getPrototypeOf(this) as object | null;
      if (!proto || !shouldRecordForInstance(proto, this)) return;
      stageResolverMethod(proto, {
        kind,
        methodName,
        fieldName,
        typeRef,
        options,
        params: [],
      });
    });
  };
}

/** 声明 Query 根字段。 */
export function Query(typeOrName?: TypeOrFunc, options: FieldOptions = {}) {
  return createRootMethodDecorator("query", typeOrName, options);
}

/** 声明 Mutation 根字段。 */
export function Mutation(typeOrName?: TypeOrFunc, options: FieldOptions = {}) {
  return createRootMethodDecorator("mutation", typeOrName, options);
}

/** 声明 Subscription 根字段。 */
export function Subscription<TPayload = any, TArgs = any, TContext = any>(
  typeOrName?: TypeOrFunc,
  options: SubscriptionOptions<TPayload, TArgs, TContext> = {},
) {
  return createRootMethodDecorator("subscription", typeOrName, options);
}

/** 声明对象类型的字段解析器。 */
export function ResolveField(typeOrName?: TypeOrFunc, options: FieldOptions = {}) {
  return createRootMethodDecorator("resolveField", typeOrName, options);
}
