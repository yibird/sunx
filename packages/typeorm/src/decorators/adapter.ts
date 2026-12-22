import { TypeOrmConfigurationError } from "../errors.ts";

/** TC39 Stage 3 类装饰器签名（兼容 TypeORM 类装饰器）。 */
export type StandardClassDecorator = <T extends abstract new (...args: any[]) => any>(
  target: T,
  context: ClassDecoratorContext<T>,
) => void;

/** TC39 Stage 3 属性装饰器签名（兼容 plain field、auto-accessor、getter 与 setter）。 */
export type StandardPropertyDecorator = (
  value: any,
  context:
    | ClassFieldDecoratorContext
    | ClassAccessorDecoratorContext
    | ClassGetterDecoratorContext
    | ClassSetterDecoratorContext,
) => void;

/** TC39 Stage 3 方法装饰器签名（用于实体生命周期监听器）。 */
export type StandardMethodDecorator = (
  value: (...args: any[]) => any,
  context: ClassMethodDecoratorContext,
) => void;

/** TC39 Stage 3 类或属性通用装饰器签名（用于 `@Index`、`@Unique`、`@Check`）。 */
export type StandardClassOrPropertyDecorator = (
  targetOrValue: any,
  context:
    | ClassDecoratorContext
    | ClassFieldDecoratorContext
    | ClassAccessorDecoratorContext
    | ClassGetterDecoratorContext
    | ClassSetterDecoratorContext,
) => void;

/** TC39 Stage 3 全种类通用装饰器（用于 `legacy()`）。 */
export type StandardDecorator = (
  targetOrValue: any,
  context:
    | ClassDecoratorContext
    | ClassFieldDecoratorContext
    | ClassAccessorDecoratorContext
    | ClassGetterDecoratorContext
    | ClassSetterDecoratorContext
    | ClassMethodDecoratorContext,
) => void;

export type LegacyDecorator = (...args: any[]) => any;

interface PendingMember {
  readonly kind: "field" | "accessor" | "getter" | "setter" | "method";
  readonly name: string | symbol;
  readonly value: unknown;
  readonly apply: (target: Function) => void;
}

const pendingByMetadata = new WeakMap<object, PendingMember[]>();
const decoratedMetadata = new WeakSet<object>();
const appliedOnTarget = new WeakMap<Function, Set<PendingMember>>();
const flushingClasses = new WeakSet<Function>();

const METADATA_FALLBACK_SYMBOL = Symbol.for("Symbol.metadata");

function recordPending(metadata: object | undefined, entry: PendingMember): void {
  if (!metadata || typeof metadata !== "object") {
    throw new TypeOrmConfigurationError(
      `Cannot record TypeORM decorator for "${String(entry.name)}": missing TC39 Stage 3 decorator metadata context.`,
    );
  }
  let list = pendingByMetadata.get(metadata);
  if (!list) {
    list = [];
    pendingByMetadata.set(metadata, list);
  }
  list.push(entry);
}

/** 读取类自身（不沿原型链）持有的 TC39 Stage 3 metadata 对象。 */
function readOwnMetadataObject(ctor: Function): object | undefined {
  const nativeSymbol = (Symbol as { metadata?: symbol }).metadata;
  if (nativeSymbol !== undefined) {
    const own = Object.getOwnPropertyDescriptor(ctor, nativeSymbol)?.value;
    if (own !== null && typeof own === "object") return own;
  }
  const fallback = Object.getOwnPropertyDescriptor(ctor, METADATA_FALLBACK_SYMBOL)?.value;
  if (fallback !== null && typeof fallback === "object") return fallback;
  // 兜底：兼容未 polyfill Symbol.metadata 的运行时/打包器生成的私有 metadata symbol
  for (const sym of Object.getOwnPropertySymbols(ctor)) {
    const value = Object.getOwnPropertyDescriptor(ctor, sym)?.value;
    if (value !== null && typeof value === "object" && pendingByMetadata.has(value)) {
      return value;
    }
  }
  return undefined;
}

/**
 * 将 `metadata` 及其未独立装饰的祖先类上记录的成员装饰器应用到 `target`。
 * - 若某个祖先类已经拥有类装饰器（在 `decoratedMetadata` 中），在那里停止，交由 TypeORM 的 `inheritanceTree` 继承；
 * - 若某个祖先类是无 `@Entity()` 的抽象基类，则把它的列/关系/监听器应用到当前实体 `target`；
 * - 通过 `appliedOnTarget` 严格去重，避免多个类装饰器叠加时重复注册元数据。
 */
function flushPendingForMetadata(target: Function, metadata: object | undefined): void {
  if (!metadata || typeof metadata !== "object") return;
  if (flushingClasses.has(target)) return;
  flushingClasses.add(target);

  try {
    const chain: object[] = [];
    let current: object | null = metadata;
    while (current !== null && typeof current === "object") {
      if (current !== metadata && decoratedMetadata.has(current)) {
        break;
      }
      chain.push(current);
      const next = Object.getPrototypeOf(current) as object | null;
      if (next === Object.prototype) break;
      current = next;
    }

    let applied = appliedOnTarget.get(target);
    if (!applied) {
      applied = new Set();
      appliedOnTarget.set(target, applied);
    }

    // 自基类向子类顺序应用，确保列顺序符合继承直觉
    for (let i = chain.length - 1; i >= 0; i--) {
      const entries = pendingByMetadata.get(chain[i]!);
      if (!entries) continue;
      for (const entry of entries) {
        if (applied.has(entry)) continue;
        applied.add(entry);
        entry.apply(target);
      }
    }
  } finally {
    flushingClasses.delete(target);
  }
}

/** 供嵌入式类（`@Column(() => Address)`，无类装饰器）及 `TypeOrmModule` 初始化前主动冲刷待应用装饰器。 */
export function flushEntityDecorators(ctor: Function): void {
  const metadata = readOwnMetadataObject(ctor);
  if (metadata) {
    flushPendingForMetadata(ctor, metadata);
  }
}

function makeMemberEntry(
  legacyDecorator: LegacyDecorator,
  value: unknown,
  context:
    | ClassFieldDecoratorContext
    | ClassAccessorDecoratorContext
    | ClassGetterDecoratorContext
    | ClassSetterDecoratorContext
    | ClassMethodDecoratorContext,
): PendingMember {
  const name = context.name;
  const kind = context.kind;
  return {
    kind,
    name,
    value,
    apply(target: Function) {
      if (kind === "method") {
        const proto = target.prototype as object;
        const descriptor = Object.getOwnPropertyDescriptor(proto, name) ?? {
          value,
          writable: true,
          enumerable: false,
          configurable: true,
        };
        legacyDecorator(proto, name, descriptor);
      } else {
        legacyDecorator(target.prototype, name);
      }
    },
  };
}

/**
 * 将任意 TypeORM（或第三方）传统实验性装饰器适配为 TC39 Stage 3 标准装饰器。
 *
 * - 类装饰器会先冲刷当前类及未装饰基类的成员装饰器，再执行原装饰器；
 * - 成员装饰器（field / accessor / getter / setter / method）先登记在 `context.metadata`，
 *   等待类装饰器执行（或嵌入式类首次被读取）时再统一应用。
 */
export function legacy(legacyDecorator: LegacyDecorator): StandardDecorator {
  if (typeof legacyDecorator !== "function") {
    throw new TypeOrmConfigurationError("legacy() requires a decorator function.");
  }
  return (targetOrValue, context) => {
    if (context.kind === "class") {
      decoratedMetadata.add(context.metadata);
      flushPendingForMetadata(targetOrValue as Function, context.metadata);
      legacyDecorator(targetOrValue);
      return;
    }
    if (context.static) {
      throw new TypeOrmConfigurationError(
        `TypeORM decorator for "${String(context.name)}" cannot be applied to a static member.`,
      );
    }
    recordPending(context.metadata, makeMemberEntry(legacyDecorator, targetOrValue, context));
  };
}

export function adaptClass(legacyDecorator: LegacyDecorator): StandardClassDecorator {
  return (target, context) => {
    decoratedMetadata.add(context.metadata);
    flushPendingForMetadata(target as unknown as Function, context.metadata);
    legacyDecorator(target);
  };
}

export function adaptProperty(legacyDecorator: LegacyDecorator): StandardPropertyDecorator {
  return (value, context) => {
    if (context.static) {
      throw new TypeOrmConfigurationError(
        `TypeORM property decorator for "${String(context.name)}" cannot be applied to a static member.`,
      );
    }
    recordPending(context.metadata, makeMemberEntry(legacyDecorator, value, context));
  };
}

export function adaptMethod(legacyDecorator: LegacyDecorator): StandardMethodDecorator {
  return (value, context) => {
    if (context.static) {
      throw new TypeOrmConfigurationError(
        `TypeORM listener decorator for "${String(context.name)}" cannot be applied to a static method.`,
      );
    }
    recordPending(context.metadata, makeMemberEntry(legacyDecorator, value, context));
  };
}

export function adaptClassOrProperty(
  legacyDecorator: LegacyDecorator,
): StandardClassOrPropertyDecorator {
  return (targetOrValue, context) => {
    if (context.kind === "class") {
      decoratedMetadata.add(context.metadata);
      flushPendingForMetadata(targetOrValue as Function, context.metadata);
      legacyDecorator(targetOrValue);
      return;
    }
    if (context.static) {
      throw new TypeOrmConfigurationError(
        `TypeORM decorator for "${String(context.name)}" cannot be applied to a static member.`,
      );
    }
    recordPending(context.metadata, makeMemberEntry(legacyDecorator, targetOrValue, context));
  };
}
