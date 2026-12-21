/** `@sunxjs/sql` 发布的稳定领域事件名常量（遵循 `<domain>.<subject>.<action>` 约定）。 */
export const SQL_EVENTS = Object.freeze({
  connectionVerified: "sql.connection.verified",
  connectionVerifyFailed: "sql.connection.verifyFailed",
  connectionHealthChecked: "sql.connection.healthChecked",
  connectionClosed: "sql.connection.closed",
  connectionCloseFailed: "sql.connection.closeFailed",
} as const);

export type SqlEventName = (typeof SQL_EVENTS)[keyof typeof SQL_EVENTS];
