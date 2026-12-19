import { GraphQLSchemaError } from "./errors.ts";
import {
  addClassEnhancer,
  addFieldMetadata,
  registerEnumMeta,
  registerUnionToken,
  setClassTypeMetadata,
  setResolverClassMetadata,
  stageFieldMetadata,
  stageHiddenField,
  stageMethodEnhancer,
  stageResolverMethod,
  stageResolverParam,
  shouldRecordForInstance,
  type ArgOptions,
  type EnumOptions,
  type FieldOptions,
  type GraphQLGuardInput,
  type GraphQLInterceptorInput,
  type InterfaceTypeOptions,
  type SubscriptionOptions,
  type TypeConstructor,
  type TypeOptions,
  type TypeOrFunc,
  type UnionToken,
  type UnionTypeOptions,
} from "./metadata.ts";

function isOptionsObject(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function splitNameOrOptions<TOpts extends { readonly name?: string }>(
  nameOrOptions?: string | TOpts,
): TOpts {
  if (typeof nameOrOptions === "string") {
    return { name: nameOrOptions } as TOpts;
  }
  return (nameOrOptions ?? {}) as TOpts;
}

/** 声明 GraphQL Object 类型。 */
export function ObjectType(nameOrOptions?: string | TypeOptions) {
  const options = splitNameOrOptions<TypeOptions>(nameOrOptions);
  return <T extends TypeConstructor>(target: T, context: ClassDecoratorContext<T>): void => {
    if (context.kind !== "class") {
      throw new GraphQLSchemaError("@ObjectType can only decorate a class.");
    }
    setClassTypeMetadata(target, {
      kind: "object",
      name: options.name ?? target.name,
      description: options.description,
      isAbstract: options.isAbstract,
      implements: options.implements,
    });
  };
}

/** 声明 GraphQL Input 类型。 */
export function InputType(nameOrOptions?: string | TypeOptions) {
  const options = splitNameOrOptions<TypeOptions>(nameOrOptions);
  return <T extends TypeConstructor>(target: T, context: ClassDecoratorContext<T>): void => {
    if (context.kind !== "class") {
      throw new GraphQLSchemaError("@InputType can only decorate a class.");
    }
    setClassTypeMetadata(target, {
      kind: "input",
      name: options.name ?? target.name,
      description: options.description,
      isAbstract: options.isAbstract,
    });
  };
}

/** 声明 GraphQL Interface 类型。 */
export function InterfaceType(nameOrOptions?: string | InterfaceTypeOptions) {
  const options = splitNameOrOptions<InterfaceTypeOptions>(nameOrOptions);
  return <T extends TypeConstructor>(target: T, context: ClassDecoratorContext<T>): void => {
    if (context.kind !== "class") {
      throw new GraphQLSchemaError("@InterfaceType can only decorate a class.");
    }
    setClassTypeMetadata(target, {
      kind: "interface",
      name: options.name ?? target.name,
      description: options.description,
      isAbstract: options.isAbstract,
      implements: options.implements,
      resolveType: options.resolveType,
    });
  };
}

/** 声明可复用的参数对象类型（`@Args(() => MyArgs)`）。 */
export function ArgsType() {
  return <T extends TypeConstructor>(target: T, context: ClassDecoratorContext<T>): void => {
    if (context.kind !== "class") {
      throw new GraphQLSchemaError("@ArgsType can only decorate a class.");
    }
    setClassTypeMetadata(target, {
      kind: "args",
      name: target.name,
    });
  };
}

/**
 * 声明对象/输入/接口字段。
 * TC39 Stage 3 下可装饰类字段（`class Foo { @Field(String) name!: string }`）或 getter。
 */
export function Field(typeOrFunc?: TypeOrFunc, options: FieldOptions = {}) {
  return (
    _value: unknown,
    context: ClassFieldDecoratorContext | ClassGetterDecoratorContext,
  ): void => {
    if (context.kind !== "field" && context.kind !== "getter") {
      throw new GraphQLSchemaError("@Field can only decorate a class field or getter.");
    }
    const propertyKey = String(context.name);
    const meta = {
      propertyKey,
      name: options.name ?? propertyKey,
      typeRef: typeOrFunc,
      description: options.description,
      nullable: options.nullable,
      defaultValue: options.defaultValue,
      deprecationReason: options.deprecationReason,
      complexity: options.complexity,
    };
    context.addInitializer(function (this: unknown) {
      if (!this || typeof this !== "object") return;
      const ctor = this.constructor;
      if (typeof ctor === "function") {
        addFieldMetadata(ctor, meta);
      }
      const proto = Object.getPrototypeOf(this) as object | null;
      if (proto) {
        stageFieldMetadata(proto, meta);
      }
    });
    // 同时在类装饰阶段无实例情况下的兜底：仅靠 ClassFieldDecoratorContext 无法直接拿到 ctor，
    // 因此我们也在 schema-builder 中通过实例化一次无参 DTO / 或配合 static 标记收集字段。
    // 为保证零实例化副作用也能可靠采集，使用下方的全局 staging hook（通过 addInitializer 触发）。
    void meta;
  };
}

/** 隐藏从父类继承的字段（配合 `PartialType`/`PickType`/`OmitType` 或继承链使用）。 */
export function HideField() {
  return (
    _value: unknown,
    context: ClassFieldDecoratorContext | ClassGetterDecoratorContext,
  ): void => {
    if (context.kind !== "field" && context.kind !== "getter") {
      throw new GraphQLSchemaError("@HideField can only decorate a class field or getter.");
    }
    const propertyKey = String(context.name);
    context.addInitializer(function (this: unknown) {
      if (!this || typeof this !== "object") return;
      const proto = Object.getPrototypeOf(this) as object | null;
      if (proto) stageHiddenField(proto, propertyKey);
    });
  };
}

/** 注册 TypeScript enum 或 `as const` 对象为 GraphQL Enum 类型。 */
export function registerEnumType<T extends Record<string, string | number>>(
  enumObject: T,
  options: EnumOptions<T>,
): T {
  if (!enumObject || typeof enumObject !== "object") {
    throw new GraphQLSchemaError("registerEnumType() expects an enum object.");
  }
  if (!options?.name || typeof options.name !== "string") {
    throw new GraphQLSchemaError("registerEnumType() requires a non-empty name.");
  }
  registerEnumMeta(enumObject, {
    enumObject,
    name: options.name,
    description: options.description,
    valuesMap: options.valuesMap as Record<
      string,
      { description?: string; deprecationReason?: string }
    >,
  });
  return enumObject;
}

/** 创建 GraphQL Union 类型令牌。 */
export function createUnionType<const T extends readonly TypeConstructor[]>(
  options: UnionTypeOptions<T>,
): UnionToken<T> {
  if (!options?.name || typeof options.name !== "string") {
    throw new GraphQLSchemaError("createUnionType() requires a non-empty name.");
  }
  if (typeof options.types !== "function") {
    throw new GraphQLSchemaError("createUnionType() requires a types: () => [...] function.");
  }
  const token: UnionToken<T> = Object.freeze({
    __sunxGraphQLUnion: true as const,
    name: options.name,
    types: options.types,
    description: options.description,
    resolveType: options.resolveType,
  });
  registerUnionToken(token);
  return token;
}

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
    if (typeof typeOrName === "string") {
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

/** 在 Resolver 类或方法上绑定一个或多个守卫。 */
export function UseGuards(...guards: readonly GraphQLGuardInput[]) {
  return (_value: unknown, context: ClassDecoratorContext | ClassMethodDecoratorContext): void => {
    if (context.kind === "class") {
      addClassEnhancer(_value as Function, (enh) => {
        enh.guards.push(...guards);
      });
    } else if (context.kind === "method") {
      const methodName = String(context.name);
      context.addInitializer(function (this: unknown) {
        if (!this || typeof this !== "object") return;
        const proto = Object.getPrototypeOf(this) as object | null;
        if (proto && shouldRecordForInstance(proto, this)) {
          stageMethodEnhancer(proto, methodName, (enh) => {
            enh.guards.push(...guards);
          });
        }
      });
    } else {
      throw new GraphQLSchemaError("@UseGuards can only decorate a class or method.");
    }
  };
}

/** 在 Resolver 类或方法上绑定一个或多个拦截器。 */
export function UseInterceptors(...interceptors: readonly GraphQLInterceptorInput[]) {
  return (_value: unknown, context: ClassDecoratorContext | ClassMethodDecoratorContext): void => {
    if (context.kind === "class") {
      addClassEnhancer(_value as Function, (enh) => {
        enh.interceptors.push(...interceptors);
      });
    } else if (context.kind === "method") {
      const methodName = String(context.name);
      context.addInitializer(function (this: unknown) {
        if (!this || typeof this !== "object") return;
        const proto = Object.getPrototypeOf(this) as object | null;
        if (proto && shouldRecordForInstance(proto, this)) {
          stageMethodEnhancer(proto, methodName, (enh) => {
            enh.interceptors.push(...interceptors);
          });
        }
      });
    } else {
      throw new GraphQLSchemaError("@UseInterceptors can only decorate a class or method.");
    }
  };
}

/** 在 Resolver 类或方法上附加元数据（供 Guard / Interceptor 读取）。 */
export function SetGraphQLMetadata(key: string | symbol, value: unknown) {
  return (_value: unknown, context: ClassDecoratorContext | ClassMethodDecoratorContext): void => {
    if (context.kind === "class") {
      addClassEnhancer(_value as Function, (enh) => {
        enh.metadata.set(key, value);
      });
    } else if (context.kind === "method") {
      const methodName = String(context.name);
      context.addInitializer(function (this: unknown) {
        if (!this || typeof this !== "object") return;
        const proto = Object.getPrototypeOf(this) as object | null;
        if (proto && shouldRecordForInstance(proto, this)) {
          stageMethodEnhancer(proto, methodName, (enh) => {
            enh.metadata.set(key, value);
          });
        }
      });
    } else {
      throw new GraphQLSchemaError("@SetGraphQLMetadata can only decorate a class or method.");
    }
  };
}
