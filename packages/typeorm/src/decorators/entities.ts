import {
  Check as TypeOrmCheck,
  ChildEntity as TypeOrmChildEntity,
  Entity as TypeOrmEntity,
  Index as TypeOrmIndex,
  TableInheritance as TypeOrmTableInheritance,
  Tree as TypeOrmTree,
  Unique as TypeOrmUnique,
  ViewEntity as TypeOrmViewEntity,
  type Check as _CheckType,
  type ChildEntity as _ChildEntityType,
  type Column as _ColumnType,
  type EntityOptions,
  type IndexOptions,
} from "typeorm";
import type { UniqueOptions } from "typeorm/decorator/options/UniqueOptions.js";
import type { ViewEntityOptions } from "typeorm/decorator/options/ViewEntityOptions.js";
import type { TreeType } from "typeorm/metadata/types/TreeTypes.js";
import type { ClosureTreeOptions } from "typeorm/metadata/types/ClosureTreeOptions.js";
import {
  type StandardClassDecorator,
  type StandardClassOrPropertyDecorator,
  type LegacyDecorator,
  adaptClass,
  adaptClassOrProperty,
} from "./adapter.ts";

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

// Keep unused type imports referenced cleanly (avoid unused-type drift across TypeORM releases)
export type { _CheckType, _ChildEntityType, _ColumnType };
