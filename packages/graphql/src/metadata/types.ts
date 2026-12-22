export type TypeConstructor<T = any> = abstract new (...args: never[]) => T;
export type ConcreteConstructor<T = any> = new (...args: never[]) => T;
export type ReturnTypeRef = unknown;
export type ReturnTypeFunc = () => ReturnTypeRef;
export type TypeOrFunc = ReturnTypeRef | ReturnTypeFunc;

export type NullableOption = boolean | "items" | "itemsAndList";

export interface TypeOptions {
  readonly name?: string;
  readonly description?: string;
  readonly isAbstract?: boolean;
  readonly implements?: readonly TypeConstructor[] | (() => readonly TypeConstructor[]);
}

export interface InterfaceTypeOptions extends TypeOptions {
  readonly resolveType?: (
    value: any,
    context: any,
    info: any,
  ) =>
    | string
    | TypeConstructor
    | null
    | undefined
    | Promise<string | TypeConstructor | null | undefined>;
}

export interface FieldOptions {
  readonly name?: string;
  readonly description?: string;
  readonly nullable?: NullableOption;
  readonly defaultValue?: unknown;
  readonly deprecationReason?: string;
  readonly complexity?: number;
}

export interface EnumValueOptions {
  readonly description?: string;
  readonly deprecationReason?: string;
}

export interface EnumOptions<T extends Record<string, string | number>> {
  readonly name: string;
  readonly description?: string;
  readonly valuesMap?: Partial<Record<keyof T, EnumValueOptions>>;
}

export interface UnionTypeOptions<
  T extends readonly TypeConstructor[] = readonly TypeConstructor[],
> {
  readonly name: string;
  readonly types: () => T;
  readonly description?: string;
  readonly resolveType?: (
    value: any,
    context: any,
    info: any,
  ) =>
    | string
    | TypeConstructor
    | null
    | undefined
    | Promise<string | TypeConstructor | null | undefined>;
}

export interface StandardSchemaLike<Input = unknown, Output = Input> {
  readonly "~standard": {
    readonly version: 1;
    readonly validate: (value: unknown) =>
      | { readonly value: Output; readonly issues?: undefined }
      | {
          readonly issues: readonly {
            readonly message: string;
            readonly path?: readonly unknown[];
          }[];
        }
      | Promise<
          | { readonly value: Output; readonly issues?: undefined }
          | {
              readonly issues: readonly {
                readonly message: string;
                readonly path?: readonly unknown[];
              }[];
            }
        >;
  };
}

export interface ArgOptions {
  readonly name?: string;
  readonly description?: string;
  readonly nullable?: NullableOption;
  readonly defaultValue?: unknown;
  readonly type?: TypeOrFunc;
  readonly schema?: StandardSchemaLike;
}

export interface SubscriptionOptions<
  TPayload = any,
  TArgs = any,
  TContext = any,
> extends FieldOptions {
  readonly filter?: (
    payload: TPayload,
    variables: TArgs,
    context: TContext,
    info: any,
  ) => boolean | Promise<boolean>;
  readonly resolve?: (
    payload: TPayload,
    variables: TArgs,
    context: TContext,
    info: any,
  ) => unknown | Promise<unknown>;
}

export type FieldKind = "object" | "input" | "interface" | "args";

export interface ClassTypeMetadata {
  readonly kind: FieldKind;
  readonly name: string;
  readonly description?: string;
  readonly isAbstract?: boolean;
  readonly implements?: readonly TypeConstructor[] | (() => readonly TypeConstructor[]);
  readonly resolveType?: InterfaceTypeOptions["resolveType"];
}

export interface FieldMetadata {
  readonly propertyKey: string;
  readonly name: string;
  readonly typeRef?: TypeOrFunc;
  readonly description?: string;
  readonly nullable?: NullableOption;
  readonly defaultValue?: unknown;
  readonly deprecationReason?: string;
  readonly complexity?: number;
}

export type ParamDescriptor =
  | {
      readonly kind: "arg";
      readonly name: string;
      readonly typeRef?: TypeOrFunc;
      readonly options: ArgOptions;
    }
  | {
      readonly kind: "args";
      readonly typeRef?: TypeOrFunc;
      readonly schema?: StandardSchemaLike;
    }
  | { readonly kind: "parent" }
  | { readonly kind: "context" }
  | { readonly kind: "info" };

export type ResolverMethodKind = "query" | "mutation" | "subscription" | "resolveField";

export interface ResolverMethodMetadata {
  readonly kind: ResolverMethodKind;
  readonly methodName: string;
  readonly fieldName: string;
  readonly typeRef?: TypeOrFunc;
  readonly options: FieldOptions & SubscriptionOptions;
  readonly params: ParamDescriptor[];
}

export interface ResolverClassMetadata {
  readonly targetType?: TypeOrFunc;
}

export interface EnumMetadata {
  readonly enumObject: Record<string, string | number>;
  readonly name: string;
  readonly description?: string;
  readonly valuesMap?: Record<string, EnumValueOptions>;
}

export interface UnionToken<T extends readonly TypeConstructor[] = readonly TypeConstructor[]> {
  readonly __sunxGraphQLUnion: true;
  readonly name: string;
  readonly types: () => T;
  readonly description?: string;
  readonly resolveType?: UnionTypeOptions<T>["resolveType"];
}

export interface GraphQLGuardLike {
  canActivate(context: any): boolean | Promise<boolean>;
}

export type GraphQLGuardInput =
  | GraphQLGuardLike
  | ((context: any) => boolean | Promise<boolean>)
  | ConcreteConstructor<GraphQLGuardLike>;

export interface GraphQLInterceptorLike {
  intercept(context: any, next: () => Promise<unknown>): Promise<unknown>;
}

export type GraphQLInterceptorInput =
  | GraphQLInterceptorLike
  | ((context: any, next: () => Promise<unknown>) => Promise<unknown>)
  | ConcreteConstructor<GraphQLInterceptorLike>;

export interface ResolverEnhancers {
  readonly guards: GraphQLGuardInput[];
  readonly interceptors: GraphQLInterceptorInput[];
  readonly metadata: Map<string | symbol, unknown>;
}
