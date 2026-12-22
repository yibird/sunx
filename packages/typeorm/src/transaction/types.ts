import type { EntityManager } from "typeorm";
import type { IsolationLevel } from "typeorm/driver/types/IsolationLevel.js";
import type { TransactionPropagation } from "../events.ts";

export interface TransactionOptions {
  /** 事务传播语义：默认 `"required"`（加入当前事务或新建事务）。 */
  readonly propagation?: TransactionPropagation;
  /** 事务隔离级别；仅在新建事务时生效，加入或嵌套 savepoint 时传值会直接报错。 */
  readonly isolationLevel?: IsolationLevel;
  /** 当关联的 `AbortSignal` 触发时是否自动回滚，默认 `true`。 */
  readonly cancellable?: boolean;
  /** 可选外部中止信号（优先级高于 `host.runWithSignal()` 绑定的信号）。 */
  readonly signal?: AbortSignal;
}

export interface TransactionalOptions extends TransactionOptions {
  /** 目标数据源名称，默认 `"default"`。 */
  readonly dataSource?: string;
}

export type AfterCommitCallback = () => void | Promise<void>;

export interface TransactionFrame {
  readonly manager: EntityManager;
  readonly rawManager: EntityManager;
  readonly guardedManager: EntityManager;
  readonly parent: TransactionFrame | undefined;
  readonly depth: number;
  readonly afterCommit: AfterCommitCallback[];
  finished: boolean;
}

export interface TransactionStore {
  readonly kind: "active" | "bypass";
  readonly frame: TransactionFrame | undefined;
  /** 保留外层是否处于活跃事务，用于 SQLite 上禁止 `withoutTransaction()` 内开启新事务或 `requiresNew`。 */
  readonly outerActive: boolean;
}
