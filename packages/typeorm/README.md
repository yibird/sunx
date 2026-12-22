# @sunxjs/typeorm

TypeORM integration for `@sunxjs/core` and Bun:

- **TC39 Stage 3 entity decorators**: re-exports TypeORM entity, column, relation, index, constraint, tree, and lifecycle listener decorators adapted to standard decorators (no `experimentalDecorators` or `emitDecoratorMetadata` required), plus `legacy()` for any other legacy decorator.
- **Native `bun:sqlite` driver (`BunSqliteDriver`)**: powers `type: "better-sqlite3"` without native addons or `better-sqlite3`, with `busy_timeout`, `Buffer` BLOBs, single-statement `prepare()`, and SQLCipher `key` rejection.
- **SQLite single-connection turn serialization**: serializes concurrent transactions and outside writes with `acquireTimeout` (`AcquireTimeoutError`), surviving `destroy()` / `initialize()`.
- **DI & multi-data-source modules**: `TypeOrmModule.forRoot()`, `forRootAsync()` (`useFactory` / `useClass` / `useExisting` / `dataSourceFactory`), `forFeature()`, `autoLoadEntities`, retry & rollback cleanup, and named data sources.
- **AsyncLocalStorage-backed transactions**: `TypeOrmTransactionHost` and `@Transactional()` with `required` / `nested` (savepoint) / `requiresNew`, `isolationLevel` validation, `afterCommit()`, `withoutTransaction()`, `cancellable` `AbortSignal`, and `TransactionFinishedError`.
- **Health checks & observability**: `typeormCheck()` (compatible with `@sunxjs/http-health` `health()`), `TYPEORM_EVENTS`, and `packageLogger(logger, "typeorm")`.

## Install

```bash
bun add @sunxjs/core @sunxjs/typeorm typeorm
bun add pg # optional: for PostgreSQL; SQLite uses bun:sqlite
```

## Quick Start

```ts
import { createApp, defineModule, Injectable } from "@sunxjs/core";
import {
  Column,
  Entity,
  InjectRepository,
  InjectTransactionHost,
  PrimaryGeneratedColumn,
  Transactional,
  TypeOrmModule,
  TypeOrmTransactionHost,
} from "@sunxjs/typeorm";
import type { Repository } from "typeorm";

@Entity("cats")
export class Cat {
  @PrimaryGeneratedColumn() id!: number;
  @Column("varchar") name!: string;
  @Column("int") age!: number;
}

@Injectable()
export class CatsService {
  @InjectRepository(Cat) private readonly cats!: Repository<Cat>;
  @InjectTransactionHost() private readonly host!: TypeOrmTransactionHost;

  @Transactional()
  async rename(id: number, name: string) {
    await this.cats.update(id, { name });
    return this.host.tx.findOneBy(Cat, { id });
  }
}

const CatsModule = defineModule({
  name: "CatsModule",
  imports: [TypeOrmModule.forFeature([Cat])],
  providers: [CatsService],
});

const AppModule = defineModule({
  name: "AppModule",
  imports: [
    TypeOrmModule.forRoot({
      type: "better-sqlite3",
      database: "cats.db",
      autoLoadEntities: true,
      synchronize: true,
    }),
    CatsModule,
  ],
});

const app = createApp(AppModule);
await app.init();
```

## License

MIT
