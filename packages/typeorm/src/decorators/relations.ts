import {
  JoinColumn as TypeOrmJoinColumn,
  JoinTable as TypeOrmJoinTable,
  ManyToMany as TypeOrmManyToMany,
  ManyToOne as TypeOrmManyToOne,
  OneToMany as TypeOrmOneToMany,
  OneToOne as TypeOrmOneToOne,
  RelationId as TypeOrmRelationId,
  TreeChildren as TypeOrmTreeChildren,
  TreeLevelColumn as TypeOrmTreeLevelColumn,
  TreeParent as TypeOrmTreeParent,
  type JoinColumnOptions,
  type JoinTableOptions,
  type RelationOptions,
} from "typeorm";
import type { ObjectType } from "typeorm/common/ObjectType.js";
import { type StandardPropertyDecorator, type LegacyDecorator, adaptProperty } from "./adapter.ts";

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
