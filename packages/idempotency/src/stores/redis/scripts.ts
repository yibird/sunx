/**
 * 原子获取锁 Lua 脚本：
 * - KEYS[1] = full Redis key
 * - ARGV[1] = JSON serialized processing record
 * - ARGV[2] = lockTtl (PX)
 * 返回：`[1, payload]` 表示成功获取锁；`[0, existing]` 表示已存在未过期记录。
 */
import { isError, isString } from "@sunxjs/core/internal";

export const ACQUIRE_LUA = [
  "local existing = redis.call('GET', KEYS[1])",
  "if existing then",
  "  return {0, existing}",
  "end",
  "redis.call('SET', KEYS[1], ARGV[1], 'PX', ARGV[2])",
  "return {1, ARGV[1]}",
].join("\n");

/**
 * 原子提交完成态 Lua 脚本（带栅栏令牌校验）：
 * - KEYS[1] = full Redis key
 * - ARGV[1] = expected lockToken
 * - ARGV[2] = JSON serialized completed record
 * - ARGV[3] = ttl (PX)
 * 返回：`1` 表示提交成功；`0` 表示键不存在、状态非 processing 或 lockToken 不匹配。
 */
export const COMPLETE_LUA = [
  "local existing = redis.call('GET', KEYS[1])",
  "if not existing then",
  "  return 0",
  "end",
  "local ok, decoded = pcall(cjson.decode, existing)",
  "if not ok or type(decoded) ~= 'table' then",
  "  return 0",
  "end",
  "if decoded.state ~= 'processing' or decoded.lockToken ~= ARGV[1] then",
  "  return 0",
  "end",
  "redis.call('SET', KEYS[1], ARGV[2], 'PX', ARGV[3])",
  "return 1",
].join("\n");

/**
 * 原子释放锁 Lua 脚本（带栅栏令牌校验）：
 * - KEYS[1] = full Redis key
 * - ARGV[1] = expected lockToken
 * 返回：`1` 表示已释放；`0` 表示键不存在或非当前锁持有者。
 */
export const RELEASE_LUA = [
  "local existing = redis.call('GET', KEYS[1])",
  "if not existing then",
  "  return 0",
  "end",
  "local ok, decoded = pcall(cjson.decode, existing)",
  "if not ok or type(decoded) ~= 'table' then",
  "  return 0",
  "end",
  "if decoded.state ~= 'processing' or decoded.lockToken ~= ARGV[1] then",
  "  return 0",
  "end",
  "return redis.call('DEL', KEYS[1])",
].join("\n");

/**
 * 原子续租 Lua 脚本（带栅栏令牌校验）：
 * - KEYS[1] = full Redis key
 * - ARGV[1] = expected lockToken
 * - ARGV[2] = updatedAt (ms)
 * - ARGV[3] = expiresAt (ms)
 * - ARGV[4] = lockTtl (PX)
 * 返回：`1` 表示续租成功；`0` 表示锁已过期或被其他工作线程接管。
 */
export const EXTEND_LUA = [
  "local existing = redis.call('GET', KEYS[1])",
  "if not existing then",
  "  return 0",
  "end",
  "local ok, decoded = pcall(cjson.decode, existing)",
  "if not ok or type(decoded) ~= 'table' then",
  "  return 0",
  "end",
  "if decoded.state ~= 'processing' or decoded.lockToken ~= ARGV[1] then",
  "  return 0",
  "end",
  "decoded.updatedAt = tonumber(ARGV[2])",
  "decoded.expiresAt = tonumber(ARGV[3])",
  "redis.call('SET', KEYS[1], cjson.encode(decoded), 'PX', ARGV[4])",
  "return 1",
].join("\n");

const SCRIPT_SHAS = new Map<string, string>();

export function scriptSha(script: string): string {
  const hit = SCRIPT_SHAS.get(script);
  if (hit !== undefined) return hit;
  const sha = new Bun.CryptoHasher("sha1").update(script).digest("hex");
  SCRIPT_SHAS.set(script, sha);
  return sha;
}

export function isNoScriptError(error: unknown): boolean {
  const message = isError(error) ? error.message : isString(error) ? error : "";
  return message.includes("NOSCRIPT");
}
