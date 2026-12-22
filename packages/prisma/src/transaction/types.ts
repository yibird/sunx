import type { TransactionPropagation } from "../events.ts";

/** Prisma 8 客户端最小结构约束（兼容 `@prisma/orm-postgres` 与 `@prisma/orm-sqlite`）。 */
export interface PrismaClientLike {
  transaction<R>(fn: (tx: any) => PromiseLike<R>, options?: any): Promise<R>;
  connect?(input?: any): Promise<unknown>;
  close?(): Promise<void>;
  readonly contract?: { readonly target?: string };
}

export type PrismaTxConfig<TClient> = TClient extends {
  transaction: (fn: any, options?: infer TConfig) => any;
}
  ? TConfig
  : { readonly isolationLevel?: string; readonly timeout?: number | null };

export interface PrismaTransactionOptions<TConfig = unknown> {
  /** 传播语义：默认 `"required"`（加入或新建）。 */
  readonly propagation?: TransactionPropagation;
  /** 透传给 Prisma 8 `client.transaction(fn, config)` 的配置（如 `isolationLevel`、`timeout`）；仅新建顶层事务时允许传入。 */
  readonly config?: TConfig;
  /** 当关联 `AbortSignal` 触发时是否回滚，默认 `true`。 */
  readonly cancellable?: boolean;
  /** 可选外部取消信号（优先级高于 `host.runWithSignal()`）。 */
  readonly signal?: AbortSignal;
}

export interface PrismaTransactionalOptions<
  TConfig = unknown,
> extends PrismaTransactionOptions<TConfig> {
  /** 目标客户端名称，默认 `"default"`。 */
  readonly connection?: string;
}

export type AfterCommitCallback = () => void | Promise<void>;

export interface TransactionFrame {
  readonly tx: any;
  readonly parent: TransactionFrame | undefined;
  readonly depth: number;
  readonly afterCommit: AfterCommitCallback[];
  finished: boolean;
}

export interface TransactionStore {
  readonly kind: "active" | "bypass";
  readonly frame: TransactionFrame | undefined;
}
