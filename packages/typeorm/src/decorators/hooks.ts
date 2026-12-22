import {
  AfterInsert as TypeOrmAfterInsert,
  AfterLoad as TypeOrmAfterLoad,
  AfterRemove as TypeOrmAfterRemove,
  AfterUpdate as TypeOrmAfterUpdate,
  BeforeInsert as TypeOrmBeforeInsert,
  BeforeRemove as TypeOrmBeforeRemove,
  BeforeUpdate as TypeOrmBeforeUpdate,
} from "typeorm";
import { type StandardMethodDecorator, type LegacyDecorator, adaptMethod } from "./adapter.ts";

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
