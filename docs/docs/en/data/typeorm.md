---
title: TypeORM
---

# TypeORM (`@sunxjs/typeorm`)

`@sunxjs/typeorm` integrates TypeORM into `@sunxjs/core` and Bun: `TypeOrmModule.forRoot()` initializes a `DataSource` at boot and destroys it on shutdown, `forFeature()` registers transaction-aware repositories, and `TypeOrmTransactionHost` with `@Transactional()` propagates transactions through async calls via `AsyncLocalStorage`.

Two adaptations make TypeORM fit Bun and modern TypeScript:

1. **TC39 Stage 3 decorators**: TypeORM entity, column, relation, index, constraint, tree, and listener decorators are re-exported adapted to standard decorators (no `experimentalDecorators` or `emitDecoratorMetadata` needed).
2. **Native `bun:sqlite` driver (`BunSqliteDriver`)**: powers `type: "better-sqlite3"` without installing `better-sqlite3`, paired with a single-connection turn coordinator that serializes concurrent SQLite transactions and outside writes.

---

## Installation

```bash
bun add @sunxjs/core @sunxjs/typeorm typeorm
bun add pg # optional: for PostgreSQL; SQLite uses bun:sqlite
```

---

## Defining Entities

Import decorators from `@sunxjs/typeorm`, not `typeorm`:

```ts
// src/cats/cat.entity.ts
import { Column, Entity, ManyToOne, PrimaryGeneratedColumn } from "@sunxjs/typeorm";
import { Owner } from "../owners/owner.entity.ts";

@Entity("cats")
export class Cat {
  @PrimaryGeneratedColumn() id!: number;
  // Standard decorators emit no design:type metadata; specify column types explicitly.
  @Column("varchar") name!: string;
  @Column("int") age!: number;
  @ManyToOne(() => Owner, (owner) => owner.cats, { nullable: true })
  owner!: Owner | null;
}
```

```ts
// src/owners/owner.entity.ts
import { Column, Entity, OneToMany, PrimaryGeneratedColumn } from "@sunxjs/typeorm";
import { Cat } from "../cats/cat.entity.ts";

@Entity("owners")
export class Owner {
  @PrimaryGeneratedColumn() id!: number;
  @Column("varchar") name!: string;
  @Column("int", { default: 0 }) catCount!: number;
  @OneToMany(() => Cat, (cat) => cat.owner)
  cats!: Cat[];
}
```

Give every `@Column()` its type (`@Column("varchar")`, `@Column("int")`). Relations, generated columns, date columns, and version columns do not need one.

---

## Registering a Data Source & Feature Repositories

```ts
// src/cats/cats.module.ts
import { Module } from "@sunxjs/core";
import { TypeOrmModule } from "@sunxjs/typeorm";
import { Owner } from "../owners/owner.entity.ts";
import { Cat } from "./cat.entity.ts";
import { CatsService } from "./cats.service.ts";

@Module({
  imports: [TypeOrmModule.forFeature([Cat, Owner])],
  providers: [CatsService],
})
export class CatsModule {}
```

```ts
// src/app.module.ts
import { Module } from "@sunxjs/core";
import { TypeOrmModule } from "@sunxjs/typeorm";
import { CatsModule } from "./cats/cats.module.ts";

@Module({
  imports: [
    TypeOrmModule.forRoot({
      type: "better-sqlite3", // uses BunSqliteDriver automatically
      database: "cats.db",
      autoLoadEntities: true, // collects only this app's forFeature() entities
      synchronize: true,
    }),
    CatsModule,
  ],
})
export class AppModule {}
```

---

## Injecting Repositories & Transactions

```ts
import { Injectable } from "@sunxjs/core";
import {
  InjectDataSource,
  InjectEntityManager,
  InjectRepository,
  InjectTransactionHost,
  Transactional,
  TypeOrmTransactionHost,
} from "@sunxjs/typeorm";
import type { DataSource, EntityManager, Repository } from "typeorm";
import { Owner } from "../owners/owner.entity.ts";
import { Cat } from "./cat.entity.ts";

@Injectable()
export class CatsService {
  @InjectRepository(Cat) private readonly cats!: Repository<Cat>;
  @InjectTransactionHost() private readonly host!: TypeOrmTransactionHost;
  @InjectDataSource() private readonly dataSource!: DataSource;
  @InjectEntityManager() private readonly baseManager!: EntityManager;

  @Transactional()
  async adopt(catId: number, ownerId: number) {
    await this.cats.update(catId, { owner: { id: ownerId } }); // in the transaction
    await this.host.tx.increment(Owner, { id: ownerId }, "catCount", 1); // same transaction
  } // throws? both roll back
}
```

You can also inject via `getDataSourceToken(name?)`, `getEntityManagerToken(name?)`, `getTransactionHostToken(name?)`, and `getRepositoryToken(Entity, name?)` (plus default class tokens `DataSource`, `EntityManager`, and `TypeOrmTransactionHost`).

---

## Propagation, Isolation & Options

```ts
@Transactional({ propagation: "nested" }) // savepoint
async tag() {}

@Transactional({ propagation: "requiresNew" }) // separate connection (refused inside active SQLite tx)
async audit() {}

@Transactional({ isolationLevel: "SERIALIZABLE" }) // refused when joining or nesting
async transfer() {}
```

| Option | Default | Description |
|---|---|---|
| `name` | `"default"` | Names a second data source; duplicate names fail boot before connecting |
| `autoLoadEntities` | `false` | Merge entities from this app's `forFeature()` calls |
| `retryAttempts` | `0` | Retries for `initialize()` at boot |
| `retryDelay` | `3000` | Delay (ms) between retries |
| `manualInitialization` | `false` | Build the `DataSource` without calling `initialize()` |
| `acquireTimeout` | `30000` | SQLite turn-queue timeout (ms); rejects with `AcquireTimeoutError` |

Use `typeormCheck(dataSource, { query? })` directly with `@sunxjs/http-health`'s `health({ checks: { database: typeormCheck(ds) } })`.

---

## Notes on Decorators & `BunSqliteDriver`

- Re-exported decorators: `Entity`, `ViewEntity`, `ChildEntity`, `TableInheritance`, `Column`, `PrimaryColumn`, `PrimaryGeneratedColumn`, `CreateDateColumn`, `UpdateDateColumn`, `DeleteDateColumn`, `VersionColumn`, `ViewColumn`, `Generated`, `Index`, `Unique`, `Check`, `OneToOne`, `OneToMany`, `ManyToOne`, `ManyToMany`, `JoinColumn`, `JoinTable`, `RelationId`, `BeforeInsert`, `AfterInsert`, `BeforeUpdate`, `AfterUpdate`, `BeforeRemove`, `AfterRemove`, `AfterLoad`, `Tree`, `TreeChildren`, `TreeParent`, `TreeLevelColumn`, and `legacy(decorator)`.
- Undecorated base classes propagate columns to subclasses; embedded classes (`@Column(() => Address)`) flush lazily on first read.
- Lazy relations require `{ lazy: true }`; construct with `repo.create(...)` and assign the promise property afterward (`post.author = Promise.resolve(author)`).
- `BunSqliteDriver` maps `timeout` to `busy_timeout`, returns BLOBs as `Buffer`, refuses multi-statement `prepare()`, binds `undefined`/object params to `NULL`, rejects SQLCipher `key`, and exposes the `bun:sqlite` `Database` via `.native`.
