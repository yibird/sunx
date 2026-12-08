import type { ServerWebSocket } from "bun";
import type { ScopeContext } from "@sunx/core";
import type { StateKey } from "../types.ts";

/**
 * 单个 WebSocket 连接的上下文视图；每个连接独立持有状态、模块可见作用域与取消信号，
 * 在 `@OnClose` 完成后自动释放作用域并中止信号。
 */
export interface SocketContext<
  Data extends Readonly<Record<string, unknown>> = Readonly<Record<string, unknown>>,
> {
  /** 底层 Bun `ServerWebSocket` 实例，可用于 ping、pub/sub 等原生能力。 */
  readonly ws: ServerWebSocket<unknown>;
  /** 所属 Gateway 名称。 */
  readonly gateway: string;
  /** 归一化后的 Gateway 挂载路径。 */
  readonly path: string;
  /** `@OnUpgrade` 返回 `{ allow: true, data }` 时透传的强类型只读连接数据；未提供时为冻结空对象。 */
  readonly data: Readonly<Data>;
  /** 连接级共享状态容器，按需懒创建。 */
  readonly state: Map<symbol, unknown>;
  /** 读取类型化状态键对应的值；未写入时不触发 `state` 分配。 */
  get<T>(key: StateKey<T>): T | undefined;
  /** 判断类型化状态键是否已写入；未写入时不触发 `state` 分配。 */
  has(key: StateKey<unknown>): boolean;
  /** 写入类型化状态键对应的值。 */
  set<T>(key: StateKey<T>, value: T): void;
  /** 移除类型化状态键；未写入时不触发 `state` 分配。 */
  delete(key: StateKey<unknown>): boolean;
  /** 具备所属模块可见性的连接级 DI 作用域，按需懒创建并在关闭后释放。 */
  readonly scope: ScopeContext;
  /** 连接关闭后中止的取消信号，按需懒创建。 */
  readonly signal: AbortSignal;
  /** 向客户端发送文本或二进制帧。 */
  send(data: string | Uint8Array | ArrayBuffer): void;
  /** 主动关闭连接，默认关闭码 1000。 */
  close(code?: number, reason?: string): void;
}
