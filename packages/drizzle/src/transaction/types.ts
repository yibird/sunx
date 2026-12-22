import type { AfterCommitCallback } from "@sunxjs/sql";
import { SQL } from "bun";
import type { TransactionPropagation } from "../events.ts";

export type DrizzleTxConfig<TDb> = TDb extends {
  transaction: (fn: any, config?: infer TConfig) => any;
}
  ? TConfig
  : unknown;

export interface DrizzleTransactionOptions<TConfig = unknown> {
  /** 传播语义：默认 `"required"`（加入或新建）。 */
  readonly propagation?: TransactionPropagation;
  /** 透传给 Drizzle `db.transaction(fn, config)` 的配置；仅新建事务时允许传入。 */
  readonly config?: TConfig;
  /** 当关联 `AbortSignal` 触发时是否回滚，默认 `true`。 */
  readonly cancellable?: boolean;
  /** 可选外部取消信号（优先级高于 `host.runWithSignal()`）。 */
  readonly signal?: AbortSignal;
}

export interface DrizzleTransactionalOptions<
  TConfig = unknown,
> extends DrizzleTransactionOptions<TConfig> {
  /** 目标数据库名称，默认 `"default"`。 */
  readonly connection?: string;
}

export interface TransactionFrame {
  readonly tx: any;
  readonly parent: TransactionFrame | undefined;
  readonly depth: number;
  readonly afterCommit: AfterCommitCallback[];
  readonly sqlHandle: SQL | undefined;
  finished: boolean;
}

export interface TransactionStore {
  readonly kind: "active" | "bypass";
  readonly frame: TransactionFrame | undefined;
  readonly outerActive: boolean;
}
