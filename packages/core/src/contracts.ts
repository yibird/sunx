import type { Config } from "./config/config.ts";

/** Transform 与 Core 共享的构造函数依赖元数据符号键（`Symbol.for("sunx:deps")`）。 */
export const DEPENDENCIES_METADATA = Symbol.for("sunx:deps");

declare const tokenType: unique symbol;
/** 携带依赖的值类型，供 TypeScript 推导；运行时仍然是普通 Symbol。 */
export type TypedToken<T> = symbol & { readonly [tokenType]: T };
/** DI 查找键：类、Symbol 或字符串。类型参数仅约束 API，不参与运行时比较。 */
export type InjectionToken<T = unknown> =
  | (abstract new (...args: never[]) => T)
  | TypedToken<T>
  | (symbol & { readonly [tokenType]?: never })
  | string;
/** 可实例化的类构造器类型。 */
export type Constructor<T = unknown> = new (...args: never[]) => T;
/** 从类型化 Token 或类构造器中提取解析后的值类型；普通 symbol/string 退回 `unknown`。 */
export type ResolvedToken<TToken extends InjectionToken> =
  TToken extends TypedToken<infer Value>
    ? Value
    : [TToken] extends [typeof Config]
      ? Config
      : TToken extends abstract new (...args: never[]) => infer Value
        ? Value
        : unknown;
/**
 * 供 `@sunxjs/transform` 静态识别的 Token 注入标记类型；运行时完全擦除。
 * 在构造函数参数中写 `logger: Injected<typeof LOGGER>` 即可获得完整类型推导且无需实验性装饰器。
 */
export type Injected<TToken extends InjectionToken> = ResolvedToken<TToken>;
/**
 * 供 `@sunxjs/transform` 静态识别的可选 Token 注入标记类型；运行时完全擦除。
 * Provider 不可见时注入 `undefined`，无需实验性装饰器。
 */
export type OptionalInjected<TToken extends InjectionToken> = ResolvedToken<TToken> | undefined;
/** 从类型化 Token 或类 Token 中提取目标值类型；普通 symbol/string 退回 `unknown`。 */
type TokenValue<T> = T extends InjectionToken ? ResolvedToken<T> : unknown;
/** 判断 Token 是否携带可静态校验的目标类型（`TypedToken` 或类构造器）。 */
type HasTypedTarget<T> =
  T extends TypedToken<unknown>
    ? true
    : T extends abstract new (...args: never[]) => unknown
      ? true
      : false;
/**
 * 原始工厂 `inject` 参数检查映射：
 * - `TypedToken<T>`、类构造器及对应的 `{ token, optional: true }` 严格校验参数类型；
 * - 无类型字符串/普通 symbol Token 在运行时无静态值类型信息，允许调用方显式标注参数类型（如 `(port: number) => ...`）。
 */
type CheckedFactoryDependency<D extends ProviderDependency> = D extends {
  readonly token: infer T;
  readonly optional: true;
}
  ? HasTypedTarget<T> extends true
    ? TokenValue<T> | undefined
    : any
  : HasTypedTarget<D> extends true
    ? TokenValue<D>
    : any;

type CheckedFactoryDependencies<D extends readonly ProviderDependency[]> = {
  [K in keyof D]: CheckedFactoryDependency<D[K]>;
};

/**
 * 校验原始工厂 Provider 的 `inject` 参数元组与返回值类型：
 * - 当 `inject` 为字面量元组（或未声明 `inject` 的对象字面量）时，按 `CheckedFactoryDependencies<D>` 校验 `useFactory` 参数与返回值；
 * - 当 `inject` 已宽化为数组（如 `provideFactory()` 返回的 `FactoryProvider`）时，仅校验返回值与类型化 Token 兼容。
 */
type ValidateFactoryProvider<P, Token> =
  HasTypedTarget<Token> extends true
    ? ValidateFactoryWithTarget<P, TokenValue<Token>>
    : ValidateFactoryWithTarget<P, unknown>;

type ValidateFactoryWithTarget<P, Target> = P extends {
  readonly inject: infer D extends readonly ProviderDependency[];
}
  ? number extends D["length"]
    ? FactoryProvider<Target>
    : {
        readonly provide: InjectionToken<Target>;
        readonly useFactory: (
          ...dependencies: CheckedFactoryDependencies<D>
        ) => Target | Promise<Target>;
        readonly inject?: readonly ProviderDependency[];
        readonly scope?: ProviderScope;
        readonly eager?: boolean;
      }
  : "inject" extends keyof P
    ? [P["inject"]] extends [undefined]
      ? {
          readonly provide: InjectionToken<Target>;
          readonly useFactory: () => Target | Promise<Target>;
          readonly inject?: undefined;
          readonly scope?: ProviderScope;
          readonly eager?: boolean;
        }
      : FactoryProvider<Target>
    : {
        readonly provide: InjectionToken<Target>;
        readonly useFactory: () => Target | Promise<Target>;
        readonly scope?: ProviderScope;
        readonly eager?: boolean;
      };

/**
 * 编译期核对单条 Provider 的值/工厂参数与返回值/别名目标/类构造器是否与类型化 Token 或类 Token 兼容。
 * 仅从 `provide` Token 与 `inject` 元组推导约束而不回引用 `useFactory` 自身返回类型，避免 `@Module()` 中无标注工厂触发 TS7023。
 */
type ValidateProvider<P> = P extends { readonly provide: infer Token; readonly useValue: unknown }
  ? HasTypedTarget<Token> extends true
    ? ValueProvider<TokenValue<Token>>
    : P
  : P extends { readonly provide: infer Token; readonly useClass: unknown }
    ? HasTypedTarget<Token> extends true
      ? ClassProvider<TokenValue<Token>>
      : P
    : P extends { readonly provide: infer Token; readonly useFactory: unknown }
      ? ValidateFactoryProvider<P, Token>
      : P extends { readonly provide: infer Token; readonly useAlias: infer Alias }
        ? HasTypedTarget<Token> extends true
          ? [TokenValue<Alias>] extends [TokenValue<Token>]
            ? AliasProvider<TokenValue<Token>>
            : never
          : P
        : P;
/** 逐项映射 `providers` 元组（对含扩展运算符的变长元组安全降级为元素联合数组），保留字面量精度同时触发类型不匹配报错。 */
type ValidateProviders<P extends readonly ProviderLike[]> = number extends P["length"]
  ? readonly ValidateProvider<P[number]>[]
  : {
      readonly [K in keyof P]: ValidateProvider<P[K]>;
    };
type IsProviderValid<P> = P extends unknown
  ? [P] extends [ValidateProvider<P>]
    ? true
    : false
  : never;
type AllProvidersValid<P extends readonly ProviderLike[]> =
  false extends IsProviderValid<P[number]> ? false : true;
/** 保留 providers 元组的推导，逐项核对类型化 Token 的值、类、工厂参数与返回值及别名目标；合法时退化为 `unknown` 避免干扰变长元组推导，不产生运行时代码。 */
export type CheckedModule<T extends ModuleDefinition> = T extends {
  readonly providers: infer P extends readonly ProviderLike[];
}
  ? AllProvidersValid<P> extends true
    ? unknown
    : { readonly providers: ValidateProviders<P> }
  : unknown;
/** 针对 `ModuleInput` 的编译期校验：模块对象字面量应用 `CheckedModule`，`@Module` 类构造器与宽化定义保持兼容。 */
export type CheckedModuleInput<T extends ModuleInput> = T extends ModuleConstructor
  ? unknown
  : T extends ModuleDefinition
    ? CheckedModule<T>
    : unknown;

/** 描述一个构造参数；索引必须完整、唯一。无法转为运行时 Token 的参数由 Transform 明确标记为 unresolved。 */
export type DependencyDescriptor =
  | {
      readonly kind: "token";
      readonly token: InjectionToken;
      readonly index: number;
      readonly optional?: boolean;
    }
  | {
      readonly kind: "unresolved";
      readonly index: number;
      readonly typeName: string;
      readonly reason: string;
    };

/** Transform 与 Core 共用的 v1 协议。每个构造参数都有显式索引；不能映射为值的类型须保留为 `unresolved`。 */
export interface ClassDependencyMetadata {
  readonly version: 1;
  readonly dependencies: readonly DependencyDescriptor[];
}

/** 实例复用边界。Singleton 随 Application 存活，Scoped 随 ScopeContext，Transient 每次解析新建。 */
export type ProviderScope = "singleton" | "scoped" | "transient";

/** 显式可选依赖：Provider 不可见时解析为 `undefined`，创建失败仍会传播。 */
export interface OptionalDependency<T = unknown> {
  readonly token: InjectionToken<T>;
  readonly optional: true;
}

export type ProviderDependency = InjectionToken | OptionalDependency;

/** 由容器构造类实例；`inject` 显式覆盖 Transform 元数据，按构造参数顺序对应。 */
export interface ClassProvider<T = unknown> {
  readonly provide: InjectionToken<T>;
  readonly useClass: Constructor<T>;
  readonly scope?: ProviderScope;
  readonly inject?: readonly ProviderDependency[];
  /** 默认 true；false 表示 Singleton 延迟到首次解析创建。 */
  readonly eager?: boolean;
}

/** 返回外部注册的同一引用；该对象不由容器创建。 */
export interface ValueProvider<T = unknown> {
  readonly provide: InjectionToken<T>;
  readonly useValue: T;
}

/** `inject` 的顺序就是工厂实参的顺序，与依赖完成创建的先后无关。异步工厂须成功后才算创建完成。 */
export interface FactoryProvider<T = unknown> {
  readonly provide: InjectionToken<T>;
  readonly useFactory: (...dependencies: any[]) => T | Promise<T>;
  readonly inject?: readonly ProviderDependency[];
  readonly scope?: ProviderScope;
  /** 默认 true；false 表示 Singleton 延迟到首次解析创建。 */
  readonly eager?: boolean;
}

/** 将一个 Token 转发到目标 Provider，不额外创建实例。 */
export interface AliasProvider<T = unknown> {
  readonly provide: InjectionToken<T>;
  readonly useAlias: InjectionToken<T>;
}

/** 支持注册的所有对象形态 Provider 联合类型。 */
export type Provider<T = unknown> =
  ClassProvider<T> | ValueProvider<T> | FactoryProvider<T> | AliasProvider<T>;

/** 模块 `providers` 数组中允许的条目：完整 Provider 定义对象或简写类构造器。 */
export type ProviderLike = Provider | Constructor;

/** `exports` 可以列出本模块/导入模块提供的 Token，也可以列出已导入的模块（对象或 `@Module` 类）以整体再导出。 */
export type ModuleExport = InjectionToken | ModuleInput;

/** 可用作模块的类构造器；运行时必须由 `@Module` 装饰，否则编译期报错。 */
export type ModuleConstructor = abstract new (...args: never[]) => object;

/** 模块引用：普通定义对象，或 `@Module` 装饰过的类。 */
export type ModuleInput = ModuleDefinition | ModuleConstructor;

/**
 * 显式声明模块边界；定义对象身份（或类引用）用于模块去重，名称只用于日志与诊断。
 * Provider 默认归声明模块私有；`imports` 只引入对方显式导出的绑定，`exports` 可导出本地/导入的 Token 或整体再导出已导入模块。
 */
export interface ModuleDefinition {
  readonly name?: string;
  /** 受控全局模块：显式导出的 Token 对应用内所有模块可见（优先级：本地 > 显式导入 > 全局 > Core 内建）。 */
  readonly global?: boolean;
  readonly imports?: readonly ModuleInput[];
  readonly providers?: readonly ProviderLike[];
  readonly exports?: readonly ModuleExport[];
}

/**
 * 参数化模块实例。`module` 是基础定义，当前对象额外声明的 imports / providers / exports
 * 与基础定义合并；对象身份决定模块实例，重复导入同一对象才共享实例。
 */
export interface DynamicModule extends ModuleDefinition {
  /** 同一应用图只允许一个对象注册此根 Token；重复导入同一对象不受影响。 */
  readonly rootToken?: InjectionToken;
  readonly module: ModuleInput;
}

/** 解析单条依赖项（支持普通 Token 与 `{ token, optional: true }` 可选依赖）。 */
export type ResolvedDependency<D extends ProviderDependency> =
  D extends OptionalDependency<infer T>
    ? T | undefined
    : D extends InjectionToken
      ? ResolvedToken<D>
      : unknown;

/** 将 `inject` 依赖元组（含可选依赖）映射为工厂参数类型。 */
export type ResolvedDependencies<D extends readonly ProviderDependency[]> = {
  [K in keyof D]: ResolvedDependency<D[K]>;
};

/**
 * 零运行时开销的强类型工厂 Provider 辅助函数：
 * 自动从 `inject` 元组推导 `useFactory` 参数类型（含 `{ token, optional: true }`），
 * 并在编译期校验工厂返回值是否匹配 `provide` Token。
 */
export function provideFactory<
  TToken extends InjectionToken,
  const D extends readonly ProviderDependency[] = readonly [],
>(provider: {
  readonly provide: TToken;
  readonly inject?: D;
  readonly useFactory: (
    ...dependencies: ResolvedDependencies<D>
  ) => ResolvedToken<TToken> | Promise<ResolvedToken<TToken>>;
  readonly scope?: ProviderScope;
  readonly eager?: boolean;
}): FactoryProvider<ResolvedToken<TToken>> {
  return provider as FactoryProvider<ResolvedToken<TToken>>;
}

/**
 * 各基础设施包共享的异步模块配置：工厂可依赖容器 Provider（含可选依赖），
 * 返回的选项在 init 阶段归一化/校验。`imports` 用于工厂依赖所在的模块。
 */
export interface AsyncModuleConfig<Options, D extends readonly ProviderDependency[] = readonly []> {
  readonly imports?: readonly ModuleInput[];
  readonly inject?: D;
  readonly useFactory: (...dependencies: ResolvedDependencies<D>) => Options | Promise<Options>;
}

/** 编译期整模块替换项：将应用依赖图中导入的 `target` 模块替换为 `replacement`。 */
export interface ModuleOverride {
  readonly target: ModuleInput;
  readonly replacement: ModuleInput;
}

/**
 * 缺失非可选依赖时的兜底 Mock 工厂。
 * 返回非 `undefined` 值时注入为单例 Value Provider；返回 `undefined` 表示不接管（继续抛出 `ProviderNotFoundError`）。
 */
export type ProviderMocker = (token: InjectionToken) => unknown;
