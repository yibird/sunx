import { GraphQLSchemaError } from "../errors.ts";
import {
  addFieldMetadata,
  registerEnumMeta,
  registerUnionToken,
  setClassTypeMetadata,
  stageFieldMetadata,
  stageHiddenField,
} from "../metadata/registry.ts";
import type {
  EnumOptions,
  FieldOptions,
  InterfaceTypeOptions,
  TypeConstructor,
  TypeOptions,
  TypeOrFunc,
  UnionToken,
  UnionTypeOptions,
} from "../metadata/types.ts";
import { splitNameOrOptions } from "./options.ts";
import { isFunc, isString } from "@sunxjs/core/internal";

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
      if (isFunc(ctor)) {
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
  if (!options?.name || !isString(options.name)) {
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
  if (!options?.name || !isString(options.name)) {
    throw new GraphQLSchemaError("createUnionType() requires a non-empty name.");
  }
  if (!isFunc(options.types)) {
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
