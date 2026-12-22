/**
 * 原子写入会话并维护主体活跃会话集合（SET）与过期时间：
 * - KEYS[1] = session key
 * - KEYS[2] = subject active-session SET key
 * - ARGV[1] = JSON serialized AuthSessionRecord
 * - ARGV[2] = ttlMs (PX)
 * - ARGV[3] = sessionId
 * - ARGV[4] = "1" (active) | "0" (tombstone)
 */
export const SET_SESSION_LUA = [
  "local ttl = tonumber(ARGV[2])",
  "redis.call('SET', KEYS[1], ARGV[1], 'PX', ttl)",
  "if ARGV[4] == '1' then",
  "  redis.call('SADD', KEYS[2], ARGV[3])",
  "  local cur = redis.call('PTTL', KEYS[2])",
  "  if cur < ttl then",
  "    redis.call('PEXPIRE', KEYS[2], ttl)",
  "  end",
  "else",
  "  redis.call('SREM', KEYS[2], ARGV[3])",
  "end",
  "return 1",
].join("\n");

/**
 * 原子删除会话并同步从主体活跃会话集合移除：
 * - KEYS[1] = session key
 * - ARGV[1] = subject key prefix (`${prefix}:${realm}:subj:`)
 * - ARGV[2] = sessionId
 * - ARGV[3] = optional known subjectId (empty string if unknown)
 */
export const DELETE_SESSION_LUA = [
  "local existing = redis.call('GET', KEYS[1])",
  "local subjectId = ARGV[3]",
  "if existing and (not subjectId or subjectId == '') then",
  "  local ok, decoded = pcall(cjson.decode, existing)",
  "  if ok and type(decoded) == 'table' and type(decoded.subjectId) == 'string' then",
  "    subjectId = decoded.subjectId",
  "  end",
  "end",
  "local deleted = redis.call('DEL', KEYS[1])",
  "if subjectId and subjectId ~= '' then",
  "  redis.call('SREM', ARGV[1] .. subjectId, ARGV[2])",
  "end",
  "return deleted",
].join("\n");

/**
 * 原子续期会话：仅当记录仍处于 `"active"` 且未过期时更新活跃时间与过期时间并同步延长主体索引 TTL。
 * - KEYS[1] = session key
 * - ARGV[1] = now (ms)
 * - ARGV[2] = lastActiveAt (ms)
 * - ARGV[3] = expiresAt (ms)
 * - ARGV[4] = activeExpiresAt (ms or empty string)
 * - ARGV[5] = ttlMs (PX)
 * - ARGV[6] = subject key prefix (`${prefix}:${realm}:subj:`)
 */
export const TOUCH_SESSION_LUA = [
  "local raw = redis.call('GET', KEYS[1])",
  "if not raw then return 0 end",
  "local ok, rec = pcall(cjson.decode, raw)",
  "if not ok or type(rec) ~= 'table' then return 0 end",
  "if rec.status ~= 'active' then return 0 end",
  "local now = tonumber(ARGV[1])",
  "if type(rec.expiresAt) == 'number' and now >= rec.expiresAt then return 0 end",
  "if type(rec.activeExpiresAt) == 'number' and now >= rec.activeExpiresAt then return 0 end",
  "rec.lastActiveAt = tonumber(ARGV[2])",
  "rec.expiresAt = tonumber(ARGV[3])",
  "if ARGV[4] ~= '' then rec.activeExpiresAt = tonumber(ARGV[4]) end",
  "local ttl = tonumber(ARGV[5])",
  "redis.call('SET', KEYS[1], cjson.encode(rec), 'PX', ttl)",
  "if type(rec.subjectId) == 'string' and rec.subjectId ~= '' then",
  "  local subjKey = ARGV[6] .. rec.subjectId",
  "  local cur = redis.call('PTTL', subjKey)",
  "  if cur < ttl then redis.call('PEXPIRE', subjKey, ttl) end",
  "end",
  "return 1",
].join("\n");

const SCRIPT_SHA_CACHE = new Map<string, string>();
export function getScriptSha(script: string): string {
  let sha = SCRIPT_SHA_CACHE.get(script);
  if (!sha) {
    sha = new Bun.CryptoHasher("sha1").update(script).digest("hex");
    SCRIPT_SHA_CACHE.set(script, sha);
  }
  return sha;
}
