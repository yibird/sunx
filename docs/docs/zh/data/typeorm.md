---
title: TypeORM
---

# TypeORM（`@sunxjs/typeorm`）

`@sunxjs/typeorm` 为 `@sunxjs/core` 与 Bun 提供完整的 TypeORM 集成：`TypeOrmModule.forRoot()` 在应用启动时构建并初始化 `DataSource`、停机时自动销毁；`forFeature()` 注册事务感知仓储；`TypeOrmTransactionHost` 配合 `@Transactional()` 借助 `AsyncLocalStorage` 将事务自动贯穿整个异步调用链。

针对 Bun 与现代 TypeScript，本包做了两项核心适配：

1. **标准装饰器适配**：将 TypeORM 实体/列/关系/索引/树/监听器装饰器适配为 **TC39 Stage 3 标准装饰器**（无需 `experimentalDecorators` 或 `emitDecoratorMetadata`）。
2. **原生 `bun:sqlite` 驱动（`BunSqliteDriver`）**：无需安装 `better-sqlite3` 原生插件即可驱动 `type: "better-sqlite3"`，并内置单连接串行协调器防止并发事务互相串扰。

---

## 安装

```bash
bun add @sunxjs/core @sunxjs/typeorm typeorm
bun add pg # PostgreSQL 驱动；SQLite 无需额外安装
```

---

## 定义实体

从 `@sunxjs/typeorm`（而非 `typeorm`）导入实体装饰器：

```ts
// src/cats/cat.entity.ts
import { Column, Entity, ManyToOne, PrimaryGeneratedColumn } from "@sunxjs/typeorm";
import { Owner } from "../owners/owner.entity.ts";

@Entity("cats")
export class Cat {
  @PrimaryGeneratedColumn() id!: number;
  // 标准装饰器不发射 design:type 元数据，请显式指定列类型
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

:::tip 显式列类型说明

由于 TC39 Stage 3 标准装饰器不发射 TypeScript 的 `design:type` 元数据，请为每个 `@Column()` 显式传入类型（例如 `@Column("varchar")`、`@Column("int")`）。关系、主键生成、日期列（`CreateDateColumn` / `UpdateDateColumn` / `DeleteDateColumn`）与版本列（`VersionColumn`）无需显式指定类型。

:::

---

## 注册数据源与特性仓储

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
      type: "better-sqlite3", // 默认自动使用 BunSqliteDriver（bun:sqlite）
      database: "cats.db",
      autoLoadEntities: true, // 自动收集当前应用导入的 forFeature() 实体，按应用隔离
      synchronize: true,
    }),
    CatsModule,
  ],
})
export class AppModule {}
```

`autoLoadEntities: true` 仅收集**当前应用**导入的 `forFeature()` 实体，不会在多个应用实例或并行测试之间产生全局状态泄漏。

---

## 注入仓储、数据源与事务宿主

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
  // 字段装饰器注入（树实体 @Tree() 会自动注入 TreeRepository）
  @InjectRepository(Cat) private readonly cats!: Repository<Cat>;
  @InjectTransactionHost() private readonly host!: TypeOrmTransactionHost;
  @InjectDataSource() private readonly dataSource!: DataSource;
  // baseManager 始终指向 dataSource.manager，不自动跟随事务上下文
  @InjectEntityManager() private readonly baseManager!: EntityManager;

  findAll() {
    return this.cats.find({ relations: { owner: true } });
  }

  @Transactional()
  async adopt(catId: number, ownerId: number) {
    await this.cats.update(catId, { owner: { id: ownerId } }); // 自动在事务内执行
    await this.host.tx.increment(Owner, { id: ownerId }, "catCount", 1); // 同一事务
  } // 抛出异常时两者一并回滚
}
```

也支持显式构造注入或 `inject()`：

- `getDataSourceToken(name?)`（默认数据源也可直接用 `DataSource`）
- `getEntityManagerToken(name?)`（默认数据源也可直接用 `EntityManager`）
- `getTransactionHostToken(name?)`（默认数据源也可直接用 `TypeOrmTransactionHost`）
- `getRepositoryToken(Entity, name?)`

---

## 事务传播、隔离级别与钩子

```ts
@Transactional({ propagation: "nested" }) // savepoint（TypeORM 嵌套 manager.transaction()）
async tag() {}

@Transactional({ propagation: "requiresNew" }) // 独立连接新事务（SQLite 在活跃事务内会拒绝）
async audit() {}

@Transactional({ isolationLevel: "SERIALIZABLE" }) // 仅新建事务时生效；加入/嵌套时传值会抛错
async transfer() {}
```

`TypeOrmTransactionHost` 核心能力：

| 方法 / 属性 | 说明 |
|---|---|
| `host.tx` | 事务内返回受 `TransactionFinishedError` 守卫的事务 `EntityManager`；事务外返回 `dataSource.manager` |
| `host.getRepository(Entity)` | 动态跟随事务的 `Repository` / `TreeRepository` 视图，`.extend()` 自定义仓储同样跟随事务 |
| `host.withTransaction([options,] fn)` | 编程式事务，无需装饰器 |
| `host.afterCommit(fn)` | 最外层提交后按注册顺序执行；savepoint 回滚时丢弃其回调，回调异常隔离并触发 `TYPEORM_EVENTS.TransactionAfterCommitFailed` |
| `host.withoutTransaction(fn)` | 临时让 `host.tx` 回到 `dataSource.manager`；SQLite 外层事务活跃时禁止在其内部开启新事务或 `requiresNew` |
| `host.runWithSignal(signal, fn)` | 绑定请求级 `AbortSignal`，配合 `cancellable: true`（默认）在取消时自动回滚 |
| `host.isTransactionActive()` | 判断当前异步上下文是否处于活跃事务中 |

---

## 多数据源与异步配置

```ts
import { Config } from "@sunxjs/core";
import { TypeOrmModule } from "@sunxjs/typeorm";

// 多数据源：为第二个数据源指定唯一 name
TypeOrmModule.forRoot({ name: "cache", type: "better-sqlite3", database: "cache.db" });
TypeOrmModule.forFeature([Cat], "cache");

// 异步配置（同时支持 useFactory / useClass / useExisting 与 dataSourceFactory）
TypeOrmModule.forRootAsync({
  inject: [Config],
  useFactory: (config) => ({
    type: "postgres" as const,
    url: String(config.get("database.url")),
    autoLoadEntities: true,
    retryAttempts: 3,
    retryDelay: 3_000,
  }),
});
```

---

## `forRoot()` 扩展选项与健康检查

| 选项 | 默认值 | 说明 |
|---|---|---|
| `name` | `"default"` | 数据源名称；同应用重复注册同一名称会在连接前失败 |
| `autoLoadEntities` | `false` | 自动并入当前应用导入的 `forFeature()` 实体 |
| `retryAttempts` | `0` | 启动期 `initialize()` 失败重试次数 |
| `retryDelay` | `3000` | 重试间隔（毫秒） |
| `manualInitialization` | `false` | 只构建 `DataSource` 不自动调用 `initialize()` |
| `acquireTimeout` | `30000` | SQLite 单连接排队超时（毫秒），超限抛出 `AcquireTimeoutError` |

健康检查可直接配合 `@sunxjs/http` 的 `healthCheck()` 使用：

```ts
import { healthCheck } from "@sunxjs/http";
import { typeormCheck } from "@sunxjs/typeorm";

app.use(
  healthCheck({
    checks: { database: typeormCheck(dataSource) }, // 可选 { query: "SELECT 1" }
  }),
);
```

---

## 装饰器与 SQLite 细节

- 已适配导出：`Entity`、`ViewEntity`、`ChildEntity`、`TableInheritance`、`Column`、`PrimaryColumn`、`PrimaryGeneratedColumn`、`CreateDateColumn`、`UpdateDateColumn`、`DeleteDateColumn`、`VersionColumn`、`ViewColumn`、`Generated`、`Index`、`Unique`、`Check`、`OneToOne`、`OneToMany`、`ManyToOne`、`ManyToMany`、`JoinColumn`、`JoinTable`、`RelationId`、`BeforeInsert`、`AfterInsert`、`BeforeUpdate`、`AfterUpdate`、`BeforeRemove`、`AfterRemove`、`AfterLoad`、`Tree`、`TreeChildren`、`TreeParent`、`TreeLevelColumn` 以及通用适配器 `legacy(decorator)`。
- **继承与嵌入式类**：未装饰基类的列会自动应用到各子实体；无类装饰器的嵌入式类（`@Column(() => Address)`）会在 TypeORM 首次读取 thunk 时自动冲刷元数据。
- **懒加载关系**：需显式传入 `{ lazy: true }`，并通过 `repo.create(...)` 创建实例后再赋值 `post.author = Promise.resolve(author)`。
- **监听钩子**：`@BeforeInsert()` 等监听器仅在实体实例（`repo.create()`、`new Cat()`）上触发，普通对象字面量不会触发。
- **`BunSqliteDriver`**：实现 `prepare` / `pragma` / `close`，`timeout` 映射为 `busy_timeout`，BLOB 返回 `Buffer`，`prepare()` 拒绝多语句 SQL，`undefined`/对象参数绑定为 `NULL`，不支持 SQLCipher（`key` 会立即报错），通过 `.native` 暴露底层 `bun:sqlite` `Database`；也可在独立 `new DataSource({ type: "better-sqlite3", driver: BunSqliteDriver, ... })` 中直接使用。
- **SQLite 串行队列**：并发 `withTransaction()`、外部 `dataSource.manager.save/remove/softRemove/recover/transaction` 与事务外查询自动 FIFO 轮流执行；直接调用 `queryRunner.startTransaction()` 会持有队列直至 `commitTransaction()` 或 `rollbackTransaction()`（队列跨 `destroy()` / `initialize()` 存活）。
