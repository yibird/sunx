/** 单条 Server-Sent Events（SSE）事件帧结构。 */
export interface SseEvent {
  /** 事件唯一标识（禁止包含 `\r`、`\n`、`\0`）；发送成功后同步更新 `SseStream.lastEventId`。 */
  readonly id?: string;
  /** 自定义事件名（禁止包含 `\r`、`\n`）；客户端通过 `addEventListener(event, ...)` 订阅。 */
  readonly event?: string;
  /** 事件负载：字符串按行写入 `data:`，其余值经 `JSON.stringify` 序列化（`undefined` 视为空字符串）。 */
  readonly data: unknown;
  /** 建议客户端断线重连间隔（非负整数，单位毫秒）。 */
  readonly retry?: number;
}

/** `SseStream` 构造与 `SseStream.from()` 配置选项。 */
export interface SseOptions {
  /** 心跳注释间隔（毫秒），`0` 表示关闭心跳；默认 `15000`，上限 `2147483647`。 */
  readonly heartbeatMs?: number;
}
