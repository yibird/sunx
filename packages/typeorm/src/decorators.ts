import {
  AfterInsert as TypeOrmAfterInsert,
  AfterLoad as TypeOrmAfterLoad,
  AfterRemove as TypeOrmAfterRemove,
  AfterUpdate as TypeOrmAfterUpdate,
  BeforeInsert as TypeOrmBeforeInsert,
  BeforeRemove as TypeOrmBeforeRemove,
  BeforeUpdate as TypeOrmBeforeUpdate,
  Check as TypeOrmCheck,
  ChildEntity as TypeOrmChildEntity,
  Column as TypeOrmColumn,
  CreateDateColumn as TypeOrmCreateDateColumn,
  DeleteDateColumn as TypeOrmDeleteDateColumn,
  Entity as TypeOrmEntity,
  Generated as TypeOrmGenerated,
  Index as TypeOrmIndex,
  JoinColumn as TypeOrmJoinColumn,
  JoinTable as TypeOrmJoinTable,
  ManyToMany as TypeOrmManyToMany,
  ManyToOne as TypeOrmManyToOne,
  OneToMany as TypeOrmOneToMany,
  OneToOne as TypeOrmOneToOne,
  PrimaryColumn as TypeOrmPrimaryColumn,
  PrimaryGeneratedColumn as TypeOrmPrimaryGeneratedColumn,
  RelationId as TypeOrmRelationId,
  TableInheritance as TypeOrmTableInheritance,
  Tree as TypeOrmTree,
  TreeChildren as TypeOrmTreeChildren,
  TreeLevelColumn as TypeOrmTreeLevelColumn,
  TreeParent as TypeOrmTreeParent,
  Unique as TypeOrmUnique,
  UpdateDateColumn as TypeOrmUpdateDateColumn,
  VersionColumn as TypeOrmVersionColumn,
  ViewColumn as TypeOrmViewColumn,
  ViewEntity as TypeOrmViewEntity,
  type Check as _CheckType,
  type ChildEntity as _ChildEntityType,
  type Column as _ColumnType,
  type ColumnOptions,
  type EntityOptions,
  type IndexOptions,
  type JoinColumnOptions,
  type JoinTableOptions,
  type PrimaryColumnOptions,
  type RelationOptions,
} from "typeorm";
import type { ColumnCommonOptions } from "typeorm/decorator/options/ColumnCommonOptions.js";
import type { ColumnEmbeddedOptions } from "typeorm/decorator/options/ColumnEmbeddedOptions.js";
import type { ColumnEnumOptions } from "typeorm/decorator/options/ColumnEnumOptions.js";
import type { ColumnHstoreOptions } from "typeorm/decorator/options/ColumnHstoreOptions.js";
import type { ColumnNumericOptions } from "typeorm/decorator/options/ColumnNumericOptions.js";
import type { ColumnUnsignedOptions } from "typeorm/decorator/options/ColumnUnsignedOptions.js";
import type { ColumnWithLengthOptions } from "typeorm/decorator/options/ColumnWithLengthOptions.js";
import type { SpatialColumnOptions } from "typeorm/decorator/options/SpatialColumnOptions.js";
import type { UniqueOptions } from "typeorm/decorator/options/UniqueOptions.js";
import type { ViewEntityOptions } from "typeorm/decorator/options/ViewEntityOptions.js";
import type {
  SimpleColumnType,
  SpatialColumnType,
  UnsignedColumnType,
  WithLengthColumnType,
  WithPrecisionColumnType,
} from "typeorm/driver/types/ColumnTypes.js";
import type { PrimaryGeneratedColumnNumericOptions } from "typeorm/decorator/options/PrimaryGeneratedColumnNumericOptions.js";
import type { PrimaryGeneratedColumnUUIDOptions } from "typeorm/decorator/options/PrimaryGeneratedColumnUUIDOptions.js";
import type { PrimaryGeneratedColumnIdentityOptions } from "typeorm/decorator/options/PrimaryGeneratedColumnIdentityOptions.js";
import type { Generated as _GeneratedType } from "typeorm/decorator/Generated.js";
import type { TreeType } from "typeorm/metadata/types/TreeTypes.js";
import type { ClosureTreeOptions } from "typeorm/metadata/types/ClosureTreeOptions.js";
import type { ObjectType } from "typeorm/common/ObjectType.js";
import { TypeOrmConfigurationError } from "./errors.ts";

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

type LegacyDecorator = (...args: any[]) => any;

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

function adaptClass(legacyDecorator: LegacyDecorator): StandardClassDecorator {
  return (target, context) => {
    decoratedMetadata.add(context.metadata);
    flushPendingForMetadata(target as unknown as Function, context.metadata);
    legacyDecorator(target);
  };
}

function adaptProperty(legacyDecorator: LegacyDecorator): StandardPropertyDecorator {
  return (value, context) => {
    if (context.static) {
      throw new TypeOrmConfigurationError(
        `TypeORM property decorator for "${String(context.name)}" cannot be applied to a static member.`,
      );
    }
    recordPending(context.metadata, makeMemberEntry(legacyDecorator, value, context));
  };
}

function adaptMethod(legacyDecorator: LegacyDecorator): StandardMethodDecorator {
  return (value, context) => {
    if (context.static) {
      throw new TypeOrmConfigurationError(
        `TypeORM listener decorator for "${String(context.name)}" cannot be applied to a static method.`,
      );
    }
    recordPending(context.metadata, makeMemberEntry(legacyDecorator, value, context));
  };
}

function adaptClassOrProperty(legacyDecorator: LegacyDecorator): StandardClassOrPropertyDecorator {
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

// ---------------------------------------------------------------------------
// Entity / Inheritance / Tree class decorators
// ---------------------------------------------------------------------------

export function Entity(options?: EntityOptions): StandardClassDecorator;
export function Entity(name?: string, options?: EntityOptions): StandardClassDecorator;
export function Entity(
  nameOrOptions?: string | EntityOptions,
  maybeOptions?: EntityOptions,
): StandardClassDecorator {
  return adaptClass((TypeOrmEntity as LegacyDecorator)(nameOrOptions, maybeOptions));
}

export function ViewEntity(options?: ViewEntityOptions): StandardClassDecorator;
export function ViewEntity(name?: string, options?: ViewEntityOptions): StandardClassDecorator;
export function ViewEntity(
  nameOrOptions?: string | ViewEntityOptions,
  maybeOptions?: ViewEntityOptions,
): StandardClassDecorator {
  return adaptClass((TypeOrmViewEntity as LegacyDecorator)(nameOrOptions, maybeOptions));
}

export function ChildEntity(discriminatorValue?: any): StandardClassDecorator {
  return adaptClass((TypeOrmChildEntity as LegacyDecorator)(discriminatorValue));
}

export function TableInheritance(
  options?: Parameters<typeof TypeOrmTableInheritance>[0],
): StandardClassDecorator {
  return adaptClass((TypeOrmTableInheritance as LegacyDecorator)(options));
}

export function Tree(type: TreeType, options?: ClosureTreeOptions): StandardClassDecorator {
  return adaptClass((TypeOrmTree as LegacyDecorator)(type, options));
}

// ---------------------------------------------------------------------------
// Columns (including embedded class thunk flushing)
// ---------------------------------------------------------------------------

export function Column(): StandardPropertyDecorator;
export function Column(options: ColumnOptions): StandardPropertyDecorator;
export function Column(
  type: SimpleColumnType,
  options?: ColumnCommonOptions,
): StandardPropertyDecorator;
export function Column(
  type: SpatialColumnType,
  options?: ColumnCommonOptions & SpatialColumnOptions,
): StandardPropertyDecorator;
export function Column(
  type: WithLengthColumnType,
  options?: ColumnCommonOptions & ColumnWithLengthOptions,
): StandardPropertyDecorator;
export function Column(
  type: UnsignedColumnType,
  options?: ColumnCommonOptions & ColumnUnsignedOptions,
): StandardPropertyDecorator;
export function Column(
  type: WithPrecisionColumnType,
  options?: ColumnCommonOptions & ColumnNumericOptions,
): StandardPropertyDecorator;
export function Column(
  type: "enum" | "simple-enum" | "set",
  options?: ColumnCommonOptions & ColumnEnumOptions,
): StandardPropertyDecorator;
export function Column(
  type: "hstore",
  options?: ColumnCommonOptions & ColumnHstoreOptions,
): StandardPropertyDecorator;
export function Column(
  type: (type?: any) => Function,
  options?: ColumnEmbeddedOptions,
): StandardPropertyDecorator;
export function Column(typeOrOptions?: any, options?: any): StandardPropertyDecorator {
  // TypeORM 将所有函数首参视为嵌入式类 thunk `() => EmbeddedClass`；
  // 包装 thunk 以在 TypeORM 首次读取时自动冲刷嵌入式类的 Stage 3 装饰器元数据。
  const normalizedTypeOrOptions =
    typeof typeOrOptions === "function"
      ? (type?: any) => {
          const resolved = (typeOrOptions as (t?: any) => unknown)(type);
          if (typeof resolved === "function") {
            flushEntityDecorators(resolved);
          }
          return resolved;
        }
      : typeOrOptions;
  return adaptProperty((TypeOrmColumn as LegacyDecorator)(normalizedTypeOrOptions, options));
}

export function PrimaryColumn(options?: PrimaryColumnOptions): StandardPropertyDecorator;
export function PrimaryColumn(
  type?: SimpleColumnType | WithLengthColumnType | UnsignedColumnType | WithPrecisionColumnType,
  options?: PrimaryColumnOptions,
): StandardPropertyDecorator;
export function PrimaryColumn(typeOrOptions?: any, options?: any): StandardPropertyDecorator {
  return adaptProperty((TypeOrmPrimaryColumn as LegacyDecorator)(typeOrOptions, options));
}

export function PrimaryGeneratedColumn(): StandardPropertyDecorator;
export function PrimaryGeneratedColumn(
  options: PrimaryGeneratedColumnNumericOptions,
): StandardPropertyDecorator;
export function PrimaryGeneratedColumn(
  strategy: "increment",
  options?: PrimaryGeneratedColumnNumericOptions,
): StandardPropertyDecorator;
export function PrimaryGeneratedColumn(
  strategy: "uuid",
  options?: PrimaryGeneratedColumnUUIDOptions,
): StandardPropertyDecorator;
export function PrimaryGeneratedColumn(
  strategy: "rowid",
  options?: PrimaryGeneratedColumnNumericOptions,
): StandardPropertyDecorator;
export function PrimaryGeneratedColumn(
  strategy: "identity",
  options?: PrimaryGeneratedColumnIdentityOptions,
): StandardPropertyDecorator;
export function PrimaryGeneratedColumn(
  strategyOrOptions?: any,
  options?: any,
): StandardPropertyDecorator {
  return adaptProperty(
    (TypeOrmPrimaryGeneratedColumn as LegacyDecorator)(strategyOrOptions, options),
  );
}

export function CreateDateColumn(options?: ColumnOptions): StandardPropertyDecorator {
  return adaptProperty((TypeOrmCreateDateColumn as LegacyDecorator)(options));
}

export function UpdateDateColumn(options?: ColumnOptions): StandardPropertyDecorator {
  return adaptProperty((TypeOrmUpdateDateColumn as LegacyDecorator)(options));
}

export function DeleteDateColumn(options?: ColumnOptions): StandardPropertyDecorator {
  return adaptProperty((TypeOrmDeleteDateColumn as LegacyDecorator)(options));
}

export function VersionColumn(options?: ColumnOptions): StandardPropertyDecorator {
  return adaptProperty((TypeOrmVersionColumn as LegacyDecorator)(options));
}

export function ViewColumn(
  options?: Parameters<typeof TypeOrmViewColumn>[0],
): StandardPropertyDecorator {
  return adaptProperty((TypeOrmViewColumn as LegacyDecorator)(options));
}

export function Generated(
  strategy?: Parameters<typeof _GeneratedType>[0],
): StandardPropertyDecorator {
  return adaptProperty((TypeOrmGenerated as LegacyDecorator)(strategy));
}

// ---------------------------------------------------------------------------
// Indices & constraints (class or property)
// ---------------------------------------------------------------------------

export function Index(options?: IndexOptions): StandardClassOrPropertyDecorator;
export function Index(name: string, options?: IndexOptions): StandardClassOrPropertyDecorator;
export function Index(
  name: string,
  options: { synchronize: false },
): StandardClassOrPropertyDecorator;
export function Index(
  name: string,
  fields: string[],
  options?: IndexOptions,
): StandardClassOrPropertyDecorator;
export function Index(fields: string[], options?: IndexOptions): StandardClassOrPropertyDecorator;
export function Index(
  fields: (object?: any) => any[] | { [key: string]: number },
  options?: IndexOptions,
): StandardClassOrPropertyDecorator;
export function Index(
  name: string,
  fields: (object?: any) => any[] | { [key: string]: number },
  options?: IndexOptions,
): StandardClassOrPropertyDecorator;
export function Index(...args: any[]): StandardClassOrPropertyDecorator {
  return adaptClassOrProperty((TypeOrmIndex as LegacyDecorator)(...args));
}

export function Unique(
  name: string,
  fields: string[],
  options?: UniqueOptions,
): StandardClassOrPropertyDecorator;
export function Unique(fields: string[], options?: UniqueOptions): StandardClassOrPropertyDecorator;
export function Unique(
  fields: (object?: any) => any[] | { [key: string]: number },
  options?: UniqueOptions,
): StandardClassOrPropertyDecorator;
export function Unique(
  name: string,
  fields: (object?: any) => any[] | { [key: string]: number },
  options?: UniqueOptions,
): StandardClassOrPropertyDecorator;
export function Unique(...args: any[]): StandardClassOrPropertyDecorator {
  return adaptClassOrProperty((TypeOrmUnique as LegacyDecorator)(...args));
}

export function Check(expression: string): StandardClassOrPropertyDecorator;
export function Check(name: string, expression: string): StandardClassOrPropertyDecorator;
export function Check(...args: any[]): StandardClassOrPropertyDecorator {
  return adaptClassOrProperty((TypeOrmCheck as LegacyDecorator)(...args));
}

// ---------------------------------------------------------------------------
// Relations & tree members
// ---------------------------------------------------------------------------

export function OneToOne<T>(
  typeFunctionOrTarget: string | ((type?: any) => ObjectType<T>),
  options?: RelationOptions,
): StandardPropertyDecorator;
export function OneToOne<T>(
  typeFunctionOrTarget: string | ((type?: any) => ObjectType<T>),
  inverseSide?: string | ((object: T) => any),
  options?: RelationOptions,
): StandardPropertyDecorator;
export function OneToOne(...args: any[]): StandardPropertyDecorator {
  return adaptProperty((TypeOrmOneToOne as LegacyDecorator)(...args));
}

export function OneToMany<T>(
  typeFunctionOrTarget: string | ((type?: any) => ObjectType<T>),
  inverseSide: string | ((object: T) => any),
  options?: RelationOptions,
): StandardPropertyDecorator {
  return adaptProperty(
    (TypeOrmOneToMany as LegacyDecorator)(typeFunctionOrTarget, inverseSide, options),
  );
}

export function ManyToOne<T>(
  typeFunctionOrTarget: string | ((type?: any) => ObjectType<T>),
  options?: RelationOptions,
): StandardPropertyDecorator;
export function ManyToOne<T>(
  typeFunctionOrTarget: string | ((type?: any) => ObjectType<T>),
  inverseSide?: string | ((object: T) => any),
  options?: RelationOptions,
): StandardPropertyDecorator;
export function ManyToOne(...args: any[]): StandardPropertyDecorator {
  return adaptProperty((TypeOrmManyToOne as LegacyDecorator)(...args));
}

export function ManyToMany<T>(
  typeFunctionOrTarget: string | ((type?: any) => ObjectType<T>),
  options?: RelationOptions,
): StandardPropertyDecorator;
export function ManyToMany<T>(
  typeFunctionOrTarget: string | ((type?: any) => ObjectType<T>),
  inverseSide?: string | ((object: T) => any),
  options?: RelationOptions,
): StandardPropertyDecorator;
export function ManyToMany(...args: any[]): StandardPropertyDecorator {
  return adaptProperty((TypeOrmManyToMany as LegacyDecorator)(...args));
}

export function JoinColumn(): StandardPropertyDecorator;
export function JoinColumn(options: JoinColumnOptions): StandardPropertyDecorator;
export function JoinColumn(options: JoinColumnOptions[]): StandardPropertyDecorator;
export function JoinColumn(
  options?: JoinColumnOptions | JoinColumnOptions[],
): StandardPropertyDecorator {
  return adaptProperty((TypeOrmJoinColumn as LegacyDecorator)(options));
}

export function JoinTable(): StandardPropertyDecorator;
export function JoinTable(options: JoinTableOptions): StandardPropertyDecorator;
export function JoinTable(options?: JoinTableOptions): StandardPropertyDecorator {
  return adaptProperty((TypeOrmJoinTable as LegacyDecorator)(options));
}

export function RelationId<T>(
  relation: string | ((object: T) => any),
  alias?: string,
  options?: Parameters<typeof TypeOrmRelationId>[2],
): StandardPropertyDecorator {
  return adaptProperty((TypeOrmRelationId as LegacyDecorator)(relation, alias, options));
}

export function TreeChildren(options?: RelationOptions): StandardPropertyDecorator {
  return adaptProperty((TypeOrmTreeChildren as LegacyDecorator)(options));
}

export function TreeParent(options?: RelationOptions): StandardPropertyDecorator {
  return adaptProperty((TypeOrmTreeParent as LegacyDecorator)(options));
}

export function TreeLevelColumn(): StandardPropertyDecorator {
  return adaptProperty((TypeOrmTreeLevelColumn as LegacyDecorator)());
}

// ---------------------------------------------------------------------------
// Entity lifecycle listeners
// ---------------------------------------------------------------------------

export function BeforeInsert(): StandardMethodDecorator {
  return adaptMethod((TypeOrmBeforeInsert as LegacyDecorator)());
}

export function AfterInsert(): StandardMethodDecorator {
  return adaptMethod((TypeOrmAfterInsert as LegacyDecorator)());
}

export function BeforeUpdate(): StandardMethodDecorator {
  return adaptMethod((TypeOrmBeforeUpdate as LegacyDecorator)());
}

export function AfterUpdate(): StandardMethodDecorator {
  return adaptMethod((TypeOrmAfterUpdate as LegacyDecorator)());
}

export function BeforeRemove(): StandardMethodDecorator {
  return adaptMethod((TypeOrmBeforeRemove as LegacyDecorator)());
}

export function AfterRemove(): StandardMethodDecorator {
  return adaptMethod((TypeOrmAfterRemove as LegacyDecorator)());
}

export function AfterLoad(): StandardMethodDecorator {
  return adaptMethod((TypeOrmAfterLoad as LegacyDecorator)());
}

// Keep unused type imports referenced cleanly (avoid unused-type drift across TypeORM releases)
export type { _CheckType, _ChildEntityType, _ColumnType };
