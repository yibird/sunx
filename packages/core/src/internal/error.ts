/** 保留 Error 的原始消息（包括空字符串），其他抛出值按 String 转换。 */
export function errorMessage(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}
