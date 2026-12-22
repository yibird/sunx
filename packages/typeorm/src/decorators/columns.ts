import {
  Column as TypeOrmColumn,
  CreateDateColumn as TypeOrmCreateDateColumn,
  DeleteDateColumn as TypeOrmDeleteDateColumn,
  Generated as TypeOrmGenerated,
  PrimaryColumn as TypeOrmPrimaryColumn,
  PrimaryGeneratedColumn as TypeOrmPrimaryGeneratedColumn,
  UpdateDateColumn as TypeOrmUpdateDateColumn,
  VersionColumn as TypeOrmVersionColumn,
  ViewColumn as TypeOrmViewColumn,
  type ColumnOptions,
  type PrimaryColumnOptions,
} from "typeorm";
import type { ColumnCommonOptions } from "typeorm/decorator/options/ColumnCommonOptions.js";
import type { ColumnEmbeddedOptions } from "typeorm/decorator/options/ColumnEmbeddedOptions.js";
import type { ColumnEnumOptions } from "typeorm/decorator/options/ColumnEnumOptions.js";
import type { ColumnHstoreOptions } from "typeorm/decorator/options/ColumnHstoreOptions.js";
import type { ColumnNumericOptions } from "typeorm/decorator/options/ColumnNumericOptions.js";
import type { ColumnUnsignedOptions } from "typeorm/decorator/options/ColumnUnsignedOptions.js";
import type { ColumnWithLengthOptions } from "typeorm/decorator/options/ColumnWithLengthOptions.js";
import type { SpatialColumnOptions } from "typeorm/decorator/options/SpatialColumnOptions.js";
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
import {
  type StandardPropertyDecorator,
  type LegacyDecorator,
  flushEntityDecorators,
  adaptProperty,
} from "./adapter.ts";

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
