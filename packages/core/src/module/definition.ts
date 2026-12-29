// @sunxjs/transform-ignore
import type {
  CheckedModule,
  ModuleDefinition,
  ModuleExport,
  ModuleInput,
  ModuleConstructor,
  ProviderLike,
} from "../contracts.ts";
import { ModuleDefinitionError } from "../error.ts";
import { isConstructor } from "../token.ts";
import { isArray, isBoolean, isFunc } from "../internal/is.ts";

/** 保留模块定义的类型和对象身份；重复导入同一对象会共享模块，调用本函数不会注册或创建实例。 */
export function defineModule<const T extends ModuleDefinition>(
  definition: T & CheckedModule<NoInfer<T>>,
): T {
  return definition;
}

/** 跨包识别 `@Module` 装饰器；值是带 version 的冻结元数据。 */
export const MODULE_METADATA = Symbol.for("sunx:module");
/** 跨包识别 `@Global()` 受控全局模块装饰器。 */
export const GLOBAL_MODULE_METADATA = Symbol.for("sunx:module:global");

/** 类模块可声明的字段；模块名直接使用类名，避免类名与 name 字段漂移。 */
export interface ModuleOptions {
  /** 受控全局模块：显式导出的 Token 对应用内所有模块可见（优先级：本地 > 显式导入 > 全局 > Core 内建）。 */
  readonly global?: boolean;
  readonly imports?: readonly ModuleInput[];
  readonly providers?: readonly ProviderLike[];
  readonly exports?: readonly ModuleExport[];
}

export function isGlobalClass(value: unknown): boolean {
  return (
    isFunc(value) && Object.getOwnPropertyDescriptor(value, GLOBAL_MODULE_METADATA)?.value === true
  );
}

/**
 * 将 `@Module` 类标记为受控全局模块：其显式 `exports` 对应用内所有模块可见。
 * 可与 `@Module(...)` 任意顺序叠加，亦可被动态模块显式传 `global: false` 覆盖。
 */
export function Global(): <T extends ModuleConstructor>(
  target: T,
  _context?: ClassDecoratorContext,
) => T {
  return <T extends ModuleConstructor>(target: T, _context?: ClassDecoratorContext): T => {
    if (!isFunc(target) || !isConstructor(target)) {
      throw new ModuleDefinitionError("@Global can only decorate a class.");
    }
    if (Object.hasOwn(target, GLOBAL_MODULE_METADATA)) return target;
    Object.defineProperty(target, GLOBAL_MODULE_METADATA, {
      value: true,
      enumerable: false,
      configurable: false,
    });
    return target;
  };
}

/** 可放入 imports/exports/modules 的模块类；运行时必须由 `@Module` 装饰。 */
export type ModuleClass = ModuleConstructor;

interface ModuleClassMetadata {
  readonly version: 1;
  readonly definition: ModuleDefinition;
}

/** 读取类自身的 `@Module` 元数据（不沿原型链继承）；普通对象与未装饰类返回 undefined。 */
export function moduleClassDefinition(value: unknown): ModuleDefinition | undefined {
  if (!isFunc(value)) return undefined;
  const metadata = Object.getOwnPropertyDescriptor(value, MODULE_METADATA)?.value as
    Partial<ModuleClassMetadata> | undefined;
  return metadata?.version === 1 && metadata.definition ? metadata.definition : undefined;
}

/** 读取普通模块对象或 `@Module` 类的字段视图；不改变模块身份。 */
export function readModuleDefinition(input: ModuleInput): ModuleDefinition {
  const classDefinition = moduleClassDefinition(input);
  if (classDefinition) return classDefinition;
  if (isFunc(input)) {
    const label = (input as { name?: string }).name || "<anonymous>";
    throw new ModuleDefinitionError(
      `Class "${label}" is not a valid module because it is missing @Module(...) metadata. Decorate it with @Module({ ... }) or pass a defineModule({ ... }) object instead.`,
    );
  }
  if (input && typeof input === "object" && !isArray(input)) return input as ModuleDefinition;
  throw new ModuleDefinitionError(
    "Expected a module definition or a class decorated with @Module.",
  );
}

/**
 * 类形式的模块声明。模块身份仍是类引用，导入同一个类只编译一次。
 * 静态 `imports/providers/exports` 由装饰器提供，因此类值可直接作为 ModuleDefinition 使用。
 *
 * ```ts
 * @Module({ providers: [UserService, UsersController] })
 * class UsersModule {}
 *
 * const app = createApp(UsersModule);
 * ```
 */
export function Module<const O extends ModuleOptions = {}>(
  options: O & CheckedModule<NoInfer<O>> = {} as O & CheckedModule<NoInfer<O>>,
): <T extends ModuleConstructor>(target: T, _context?: ClassDecoratorContext) => T {
  if (options === null || typeof options !== "object" || isArray(options)) {
    throw new ModuleDefinitionError("Module options must be an object.");
  }
  const definition = options as ModuleDefinition;
  if (definition.global !== undefined && !isBoolean(definition.global)) {
    throw new ModuleDefinitionError("Module global option must be a boolean.");
  }
  for (const field of ["imports", "providers", "exports"] as const) {
    if (definition[field] !== undefined && !isArray(definition[field])) {
      throw new ModuleDefinitionError(`Expected ${field} array in @Module options.`);
    }
  }
  return <T extends ModuleConstructor>(target: T, _context?: ClassDecoratorContext): T => {
    if (!isFunc(target) || !isConstructor(target)) {
      throw new ModuleDefinitionError("@Module can only decorate a class.");
    }
    // 仅检查类自有属性，允许子类独立使用 `@Module` 装饰。
    if (Object.hasOwn(target, MODULE_METADATA)) {
      throw new ModuleDefinitionError(
        `Class "${target.name || "<anonymous>"}" is already decorated with @Module.`,
      );
    }
    Object.defineProperty(target, MODULE_METADATA, {
      value: Object.freeze({ version: 1, definition } satisfies ModuleClassMetadata),
      enumerable: false,
      configurable: false,
    });
    for (const field of ["imports", "providers", "exports"] as const) {
      const existing = Object.getOwnPropertyDescriptor(target, field);
      if (existing && existing.configurable === false) {
        throw new ModuleDefinitionError(
          `Class "${target.name || "<anonymous>"}" has a non-configurable static ${field} member; cannot apply @Module.`,
        );
      }
      Object.defineProperty(target, field, {
        get: () => definition[field],
        enumerable: false,
        configurable: true,
      });
    }
    return target;
  };
}
