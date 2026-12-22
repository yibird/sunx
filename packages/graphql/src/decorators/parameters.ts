import { GraphQLSchemaError } from "../errors.ts";
import { stageResolverParam, shouldRecordForInstance } from "../metadata/registry.ts";
import type { ArgOptions, TypeOrFunc } from "../metadata/types.ts";
import { isOptionsObject } from "./options.ts";

/**
 * TC39 Stage 3 方法级参数装饰器（按从上到下顺序对应方法参数列表）：
 * - `@Args("id", () => ID)` — 命名单个参数
 * - `@Args("input", () => CreateCatInput, { schema })` — 命名参数 + Standard Schema 校验
 * - `@Args("id")` — Schema-First 命名参数
 * - `@Args({ schema })` — 将全部参数对象交由 Standard Schema 校验后传入
 * - `@Args()` — 将全部参数对象原样传入
 */
export function Args(
  nameOrOptions?: string | ArgOptions,
  typeOrOptions?: TypeOrFunc | ArgOptions,
  maybeOptions?: ArgOptions,
) {
  let paramName: string | undefined;
  let typeRef: TypeOrFunc | undefined;
  let opts: ArgOptions = {};

  if (typeof nameOrOptions === "string") {
    paramName = nameOrOptions;
    if (typeof typeOrOptions === "function" || Array.isArray(typeOrOptions)) {
      typeRef = typeOrOptions;
      opts = maybeOptions ?? {};
    } else if (isOptionsObject(typeOrOptions)) {
      // Distinguish scalar/class constructor (Wait: typeof class === "function") from ArgOptions
      opts = typeOrOptions as ArgOptions;
      typeRef = opts.type;
    } else if (typeOrOptions !== undefined) {
      typeRef = typeOrOptions;
      opts = maybeOptions ?? {};
    }
  } else if (isOptionsObject(nameOrOptions)) {
    opts = nameOrOptions as ArgOptions;
    paramName = opts.name;
    typeRef = opts.type;
  }

  return (_value: unknown, context: ClassMethodDecoratorContext): void => {
    if (context.kind !== "method") {
      throw new GraphQLSchemaError("@Args can only decorate a class method.");
    }
    const methodName = String(context.name);
    context.addInitializer(function (this: unknown) {
      if (!this || typeof this !== "object") return;
      const proto = Object.getPrototypeOf(this) as object | null;
      if (!proto || !shouldRecordForInstance(proto, this)) return;
      if (paramName) {
        stageResolverParam(proto, methodName, {
          kind: "arg",
          name: paramName,
          typeRef,
          options: opts,
        });
      } else {
        stageResolverParam(proto, methodName, {
          kind: "args",
          typeRef,
          schema: opts.schema,
        });
      }
    });
  };
}

/** 注入当前字段的父对象（`parent` / `source`）。 */
export function Parent() {
  return (_value: unknown, context: ClassMethodDecoratorContext): void => {
    if (context.kind !== "method") {
      throw new GraphQLSchemaError("@Parent can only decorate a class method.");
    }
    const methodName = String(context.name);
    context.addInitializer(function (this: unknown) {
      if (!this || typeof this !== "object") return;
      const proto = Object.getPrototypeOf(this) as object | null;
      if (proto && shouldRecordForInstance(proto, this)) {
        stageResolverParam(proto, methodName, { kind: "parent" });
      }
    });
  };
}

/** 注入当前请求的 `GraphQLContext`。 */
export function Context() {
  return (_value: unknown, context: ClassMethodDecoratorContext): void => {
    if (context.kind !== "method") {
      throw new GraphQLSchemaError("@Context can only decorate a class method.");
    }
    const methodName = String(context.name);
    context.addInitializer(function (this: unknown) {
      if (!this || typeof this !== "object") return;
      const proto = Object.getPrototypeOf(this) as object | null;
      if (proto && shouldRecordForInstance(proto, this)) {
        stageResolverParam(proto, methodName, { kind: "context" });
      }
    });
  };
}

/** 注入 `graphql-js` 的 `GraphQLResolveInfo`。 */
export function Info() {
  return (_value: unknown, context: ClassMethodDecoratorContext): void => {
    if (context.kind !== "method") {
      throw new GraphQLSchemaError("@Info can only decorate a class method.");
    }
    const methodName = String(context.name);
    context.addInitializer(function (this: unknown) {
      if (!this || typeof this !== "object") return;
      const proto = Object.getPrototypeOf(this) as object | null;
      if (proto && shouldRecordForInstance(proto, this)) {
        stageResolverParam(proto, methodName, { kind: "info" });
      }
    });
  };
}
