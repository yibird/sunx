import {
  indexClassProviderModules,
  readModuleDefinition,
  type DynamicModule,
  type InjectionToken,
  type ModuleDefinition,
  type ModuleInput,
  type ModuleRef,
  type ModuleRegistry,
  type ProviderLike,
} from "@sunxjs/core";
import {
  getProcessMethodMetadata,
  getProcessorMetadata,
  type ProcessMethodMetadata,
  type ProcessorMetadata,
} from "./decorators.ts";
import { QueueDefinitionError } from "./errors.ts";
import type { ProcessorProviderEntry } from "./options/types.ts";

/** 从原型链扫描出的单个 `@Process` 方法描述。 */
export interface DiscoveredProcessMethod {
  readonly methodName: string;
  readonly metadata: ProcessMethodMetadata;
}

/** 从应用模块图中发现的单个 `@Processor` 绑定描述。 */
export interface DiscoveredProcessor {
  readonly token: InjectionToken<object>;
  readonly providerName: string;
  readonly moduleRef: ModuleRef;
  readonly metadata: ProcessorMetadata;
  readonly methods: readonly DiscoveredProcessMethod[];
}

/** 返回提供者 Token 的稳定可读名称（用于诊断与报错）。 */
export function tokenName(token: InjectionToken<unknown>): string {
  if (typeof token === "function") return token.name || "<anonymous>";
  if (typeof token === "symbol") return token.description ?? token.toString();
  return token;
}

/**
 * 沿原型链安全扫描带有 `@Process` 元数据的实例方法。
 * 严格使用 `Object.getOwnPropertyDescriptor`，绝不触发原型链上的 getter；
 * 子类覆写同名方法时即使未加 `@Process` 也会遮蔽父类方法。
 */
export function discoverProcessMethods(prototype: object): readonly DiscoveredProcessMethod[] {
  const seen = new Set<string>(["constructor"]);
  const found: DiscoveredProcessMethod[] = [];

  for (
    let current: object | null = prototype;
    current !== null && current !== Object.prototype;
    current = Object.getPrototypeOf(current)
  ) {
    for (const propertyName of Object.getOwnPropertyNames(current)) {
      if (seen.has(propertyName)) continue;
      seen.add(propertyName);
      const descriptor = Object.getOwnPropertyDescriptor(current, propertyName);
      // 仅读取数据属性的 value；若为 accessor（get/set），descriptor.value 为 undefined，不会触发 getter。
      const value = descriptor?.value as unknown;
      if (typeof value !== "function") continue;
      const metadata = getProcessMethodMetadata(value);
      if (metadata) {
        found.push(Object.freeze({ methodName: propertyName, metadata }));
      }
    }
  }

  found.sort((left, right) =>
    left.methodName < right.methodName ? -1 : left.methodName > right.methodName ? 1 : 0,
  );
  return Object.freeze(found);
}

/** 读取模块自身及动态模块基础定义中直接声明的 Provider 列表（兼容 `defineModule` 与 `@Module` 类）。 */
function providersOfModule(input: ModuleInput): readonly ProviderLike[] {
  const definition = readModuleDefinition(input);
  const base = (definition as Partial<DynamicModule>).module;
  const baseDefinition: ModuleDefinition | undefined =
    base === undefined ? undefined : readModuleDefinition(base);
  return [...(baseDefinition?.providers ?? []), ...(definition.providers ?? [])];
}

interface ProviderCandidate {
  readonly token: InjectionToken<object>;
  readonly ctor: Function;
}

/** 从一条 Provider 定义中提取带 `@Processor` 装饰器的类候选。 */
function processorCandidateFromProvider(provider: ProviderLike): ProviderCandidate | undefined {
  let token: unknown;
  let value: unknown;

  if (typeof provider === "function") {
    token = provider;
    value = provider;
  } else if (provider !== null && typeof provider === "object") {
    token = provider.provide;
    if ("useClass" in provider) value = provider.useClass;
    else if ("useValue" in provider) value = provider.useValue;
    else return undefined;
  } else {
    return undefined;
  }

  if (typeof token !== "function" && typeof token !== "string" && typeof token !== "symbol") {
    return undefined;
  }
  const ctor =
    typeof value === "function"
      ? value
      : value !== null && typeof value === "object"
        ? (value as object).constructor
        : undefined;
  if (typeof ctor !== "function" || !getProcessorMetadata(ctor)) return undefined;
  return { token: token as InjectionToken<object>, ctor };
}

/** 提取模块的可读名称，用于错误诊断。 */
function moduleLabel(input: ModuleInput): string {
  try {
    const def = readModuleDefinition(input);
    if (def.name) return def.name;
  } catch {
    // 非标准模块对象回退到函数名或匿名标签
  }
  if (typeof input === "function") return input.name || "<anonymous>";
  return "<anonymous>";
}

/**
 * 按 Sunx 统一发现策略扫描所有 `@Processor`：
 * 1. 若传入 `processors` 或 `modules`：
 *    - 优先注册显式 `processors`；
 *    - 扫描指定 `modules`（通过 `readModuleDefinition` 兼容 `@Module` 类与动态模块）；
 * 2. 若 `processors` 与 `modules` 均未提供：
 *    - 自动扫描 `MODULES.classProviders()` 全应用图中所有带 `@Processor` 的 class Provider。
 */
export async function discoverProcessors(
  modulesRegistry: ModuleRegistry,
  options: {
    readonly processors?: readonly ProcessorProviderEntry[];
    readonly modules?: readonly ModuleInput[];
  },
): Promise<readonly DiscoveredProcessor[]> {
  const classProviders = modulesRegistry.classProviders();

  interface PendingTarget {
    readonly token: InjectionToken<object>;
    readonly module: ModuleInput;
    readonly ctor?: Function;
  }

  const targets: PendingTarget[] = [];
  const addTarget = (target: PendingTarget): void => {
    // 同一模块内的同一 Token 只注册一次
    const existing = targets.some(
      (item) => item.module === target.module && item.token === target.token,
    );
    if (!existing) {
      targets.push(target);
    }
  };

  const hasExplicit = options.processors !== undefined || options.modules !== undefined;

  if (!hasExplicit) {
    // 默认模式：全应用图自动发现带 @Processor 的 class Provider
    for (const descriptor of classProviders) {
      if (!getProcessorMetadata(descriptor.ctor)) continue;
      addTarget({
        token: descriptor.token as InjectionToken<object>,
        module: descriptor.module,
        ctor: descriptor.ctor,
      });
    }
  } else {
    // 1. 显式 processors 条目（复用 @sunxjs/core indexClassProviderModules 推断归属模块）
    if (options.processors && options.processors.length > 0) {
      const classModules = indexClassProviderModules(classProviders);
      const pairCtors = new Map<ModuleInput, Map<InjectionToken, Function>>();
      for (const descriptor of classProviders) {
        let map = pairCtors.get(descriptor.module);
        if (!map) {
          map = new Map();
          pairCtors.set(descriptor.module, map);
        }
        map.set(descriptor.token, descriptor.ctor);
      }

      for (const entry of options.processors) {
        let targetModule = entry.module;
        if (targetModule === undefined) {
          const inferred = classModules.get(entry.provider);
          if (inferred === undefined || inferred.length === 0) {
            throw new QueueDefinitionError(
              `Cannot infer module for processor "${tokenName(entry.provider)}"; declare it as a class Provider or specify "module".`,
            );
          }
          if (inferred.length > 1) {
            const names = inferred.map(moduleLabel).join(", ");
            throw new QueueDefinitionError(
              `Ambiguous module for processor "${tokenName(entry.provider)}": declared in ${names}. Specify "module" explicitly.`,
            );
          }
          targetModule = inferred[0]!;
        }
        const ctor =
          pairCtors.get(targetModule)?.get(entry.provider) ??
          (typeof entry.provider === "function" ? entry.provider : undefined);
        addTarget({ token: entry.provider, module: targetModule, ctor });
      }
    }

    // 2. 指定 modules 扫描（通过 readModuleDefinition 支持 @Module 类与动态模块）
    for (const mod of options.modules ?? []) {
      try {
        modulesRegistry.module(mod);
      } catch (cause) {
        throw new QueueDefinitionError(
          `QueueModuleOptions.modules contains "${moduleLabel(mod)}", which is not part of the application graph. ` +
            "Import it in the root module or add it to QueueModuleOptions.imports.",
          { cause },
        );
      }
      for (const provider of providersOfModule(mod)) {
        const candidate = processorCandidateFromProvider(provider);
        if (!candidate) continue;
        addTarget({ token: candidate.token, module: mod, ctor: candidate.ctor });
      }
    }
  }

  const discovered: DiscoveredProcessor[] = [];

  for (const target of targets) {
    let moduleRef: ModuleRef;
    try {
      moduleRef = modulesRegistry.module(target.module);
    } catch (cause) {
      throw new QueueDefinitionError(
        `Processor "${tokenName(target.token)}" requires module "${moduleLabel(target.module)}" to be part of the application graph.`,
        { cause },
      );
    }

    // 确定处理器类及其原型：若未从 classProvider 得知 ctor（如 useValue / useFactory），则在作用域外安全解析一次以获取构造器
    let ctor = target.ctor;
    let prototype: object | null = ctor ? (ctor.prototype as object | null) : null;

    if (!ctor || !prototype) {
      let instance: unknown;
      try {
        instance = await moduleRef.resolve(target.token);
      } catch (cause) {
        throw new QueueDefinitionError(
          `Unable to resolve processor "${tokenName(target.token)}" from module "${moduleRef.name}".`,
          { cause },
        );
      }
      if (instance === null || typeof instance !== "object") {
        throw new QueueDefinitionError(
          `Processor "${tokenName(target.token)}" in module "${moduleRef.name}" must resolve to an object.`,
        );
      }
      prototype = Object.getPrototypeOf(instance) as object | null;
      ctor = (instance as object).constructor;
    }

    const metadata = typeof ctor === "function" ? getProcessorMetadata(ctor) : undefined;
    if (!metadata) {
      throw new QueueDefinitionError(
        `Provider "${tokenName(target.token)}" in module "${moduleRef.name}" is not decorated with @Processor.`,
      );
    }

    const methods = prototype ? discoverProcessMethods(prototype) : [];
    if (methods.length === 0) {
      throw new QueueDefinitionError(
        `Processor "${tokenName(target.token)}" for queue "${metadata.queue}" declares no @Process methods.`,
      );
    }

    discovered.push(
      Object.freeze({
        token: target.token,
        providerName: tokenName(target.token),
        moduleRef,
        metadata,
        methods,
      }),
    );
  }

  return Object.freeze(discovered);
}
