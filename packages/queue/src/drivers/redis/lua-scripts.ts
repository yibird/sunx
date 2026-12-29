import { createHash } from "node:crypto";
import type { CompiledLuaScript } from "./types.ts";

export function compileLuaScript(source: string): CompiledLuaScript {
  return Object.freeze({
    source,
    sha1: createHash("sha1").update(source).digest("hex"),
  });
}

/** 延迟任务原子晋升 Lua 脚本：ZSET -> main Stream（校验 jobs Hash 存在性）。 */
export const PROMOTE_DELAYED_LUA = [
  "local ids = redis.call('ZRANGEBYSCORE', KEYS[1], '-inf', ARGV[1], 'LIMIT', 0, ARGV[2])",
  "local count = 0",
  "for _, id in ipairs(ids) do",
  "  if redis.call('ZREM', KEYS[1], id) == 1 then",
  "    if redis.call('HEXISTS', KEYS[3], id) == 1 then",
  "      redis.call('XADD', KEYS[2], '*', 'jobId', id)",
  "      count = count + 1",
  "    end",
  "  end",
  "end",
  "return count",
].join("\n");

/** 任务开始执行原子 Lua 脚本：校验 PEL 归属、写入 lease 并递增 active 计数（缺失任务自动 XACK+XDEL）。 */
export const START_JOB_LUA = [
  "local pending = redis.call('XPENDING', KEYS[3], ARGV[2], ARGV[3], ARGV[3], 1)",
  "if #pending == 0 or pending[1][2] ~= ARGV[6] then return nil end",
  "local raw = redis.call('HGET', KEYS[1], ARGV[1])",
  "if not raw then",
  "  if redis.call('HDEL', KEYS[2], 'lease:' .. ARGV[3]) == 1 then redis.call('HINCRBY', KEYS[2], 'active', -1) end",
  "  redis.call('XACK', KEYS[3], ARGV[2], ARGV[3])",
  "  redis.call('XDEL', KEYS[3], ARGV[3])",
  "  return nil",
  "end",
  "local job = cjson.decode(raw)",
  "job.attempt = (tonumber(job.attempt) or 0) + 1",
  "job.status = 'active'",
  "job.startedAt = tonumber(ARGV[4])",
  "local updated = cjson.encode(job)",
  "redis.call('HSET', KEYS[1], ARGV[1], updated)",
  "if redis.call('HSET', KEYS[2], 'lease:' .. ARGV[3], ARGV[5]) == 1 then redis.call('HINCRBY', KEYS[2], 'active', 1) end",
  "return updated",
].join("\n");

/** 单次结算脚本最多淘汰的终态记录条数，避免无界 `ZRANGEBYSCORE` 阻塞 Redis 主线程。 */
const EVICT_BATCH_SIZE = 100;

/** 终态索引有界淘汰公共 Lua 片段（被 `ACK_JOB_LUA` 与 `DEAD_LETTER_JOB_LUA` 共用）。 */
const EVICT_TERMINAL_LUA = [
  "local function evictTerminal(jobsKey, completedKey, finishedAt, maxKeep, ttl)",
  "  local function removeAll(ids)",
  "    local n = #ids",
  "    local i = 1",
  "    while i <= n do",
  "      local j = math.min(i + 499, n)",
  "      redis.call('HDEL', jobsKey, unpack(ids, i, j))",
  "      redis.call('ZREM', completedKey, unpack(ids, i, j))",
  "      i = j + 1",
  "    end",
  "  end",
  "  if ttl > 0 then",
  `    local expired = redis.call('ZRANGEBYSCORE', completedKey, '-inf', finishedAt - ttl, 'LIMIT', 0, ${EVICT_BATCH_SIZE})`,
  "    if #expired > 0 then removeAll(expired) end",
  "  end",
  "  local card = redis.call('ZCARD', completedKey)",
  "  if card > maxKeep then",
  `    local overflow = redis.call('ZRANGEBYSCORE', completedKey, '-inf', '+inf', 'LIMIT', 0, math.min(card - maxKeep, ${EVICT_BATCH_SIZE}))`,
  "    if #overflow > 0 then removeAll(overflow) end",
  "  end",
  "end",
].join("\n");

/** 任务终态确认原子 Lua 脚本：校验租约 + 更新/删除状态 + 有界淘汰 + 统计更新 + `XACK` + `XDEL`。 */
export const ACK_JOB_LUA = [
  EVICT_TERMINAL_LUA,
  "local lease = 'lease:' .. ARGV[3]",
  "if redis.call('HGET', KEYS[2], lease) ~= ARGV[10] then return 0 end",
  "local finishedAt = tonumber(ARGV[6]) or 0",
  "if ARGV[4] == '1' then",
  "  redis.call('HDEL', KEYS[1], ARGV[1])",
  "  redis.call('ZREM', KEYS[4], ARGV[1])",
  "else",
  "  -- 任务可能已被 removeJob 原子删除：绝不复活已移除的任务记录",
  "  if redis.call('HEXISTS', KEYS[1], ARGV[1]) == 1 then",
  "    redis.call('HSET', KEYS[1], ARGV[1], ARGV[5])",
  "    redis.call('ZADD', KEYS[4], finishedAt, ARGV[1])",
  "    evictTerminal(KEYS[1], KEYS[4], finishedAt, tonumber(ARGV[7]) or 10000, tonumber(ARGV[8]) or 0)",
  "  end",
  "end",
  "local statField = ARGV[9] or 'completed'",
  "redis.call('HDEL', KEYS[2], lease)",
  "redis.call('HINCRBY', KEYS[2], statField, 1)",
  "redis.call('HINCRBY', KEYS[2], 'active', -1)",
  "redis.call('XACK', KEYS[3], ARGV[2], ARGV[3])",
  "redis.call('XDEL', KEYS[3], ARGV[3])",
  "return 1",
].join("\n");

/** 任务入队原子 Lua 脚本：去重 `SET PX` + `HSET` + `ZADD`/`XADD` 合并为 1 次 RTT。 */
export const ENQUEUE_JOB_LUA = [
  "if KEYS[4] then",
  "  local existing = redis.call('GET', KEYS[4])",
  "  if existing then return existing end",
  "  redis.call('SET', KEYS[4], ARGV[1], 'PX', ARGV[5])",
  "end",
  "redis.call('HSET', KEYS[1], ARGV[1], ARGV[2])",
  "if ARGV[4] == '1' then",
  "  redis.call('ZADD', KEYS[2], tonumber(ARGV[3]) or 0, ARGV[1])",
  "else",
  "  redis.call('XADD', KEYS[3], '*', 'jobId', ARGV[1])",
  "end",
  "return 1",
].join("\n");

/** 批量任务原子入队 Lua 脚本（N 条任务合并为 1 次 RTT）。 */
export const ENQUEUE_BATCH_LUA = [
  "local count = tonumber(ARGV[1]) or 0",
  "local results = {}",
  "local offset = 2",
  "for i = 1, count do",
  "  local id = ARGV[offset]",
  "  local raw = ARGV[offset + 1]",
  "  local availableAt = tonumber(ARGV[offset + 2]) or 0",
  "  local delayed = ARGV[offset + 3]",
  "  local dedupIdx = tonumber(ARGV[offset + 4]) or 0",
  "  local dedupTtl = ARGV[offset + 5]",
  "  offset = offset + 6",
  "  local dup = nil",
  "  if dedupIdx > 0 then",
  "    local dedupKey = KEYS[3 + dedupIdx]",
  "    local existing = redis.call('GET', dedupKey)",
  "    if existing then",
  "      dup = existing",
  "    else",
  "      redis.call('SET', dedupKey, id, 'PX', dedupTtl)",
  "    end",
  "  end",
  "  if dup then",
  "    results[i] = dup",
  "  else",
  "    redis.call('HSET', KEYS[1], id, raw)",
  "    if delayed == '1' then",
  "      redis.call('ZADD', KEYS[2], availableAt, id)",
  "    else",
  "      redis.call('XADD', KEYS[3], '*', 'jobId', id)",
  "    end",
  "    results[i] = 1",
  "  end",
  "end",
  "return results",
].join("\n");

/** 任务重投原子 Lua 脚本：校验租约 + 状态写回 + 重新投递 + `XACK` + `XDEL` + active 递减。 */
export const REQUEUE_JOB_LUA = [
  "local lease = 'lease:' .. ARGV[6]",
  "if redis.call('HGET', KEYS[4], lease) ~= ARGV[7] then return 0 end",
  "redis.call('HDEL', KEYS[4], lease)",
  "-- 任务可能已被 removeJob 原子删除：绝不复活已移除的任务记录",
  "if redis.call('HEXISTS', KEYS[1], ARGV[1]) == 1 then",
  "  redis.call('HSET', KEYS[1], ARGV[1], ARGV[2])",
  "  if ARGV[4] == '1' then",
  "    redis.call('ZADD', KEYS[2], tonumber(ARGV[3]) or 0, ARGV[1])",
  "  else",
  "    redis.call('XADD', KEYS[3], '*', 'jobId', ARGV[1])",
  "  end",
  "end",
  "redis.call('HINCRBY', KEYS[4], 'active', -1)",
  "redis.call('XACK', KEYS[3], ARGV[5], ARGV[6])",
  "redis.call('XDEL', KEYS[3], ARGV[6])",
  "return 1",
].join("\n");

/** 死信归档原子 Lua 脚本：状态写回 + 终态有界索引 + DLQ 流 `MAXLEN ~` + 统计更新 + `XACK` + `XDEL`。 */
export const DEAD_LETTER_JOB_LUA = [
  EVICT_TERMINAL_LUA,
  "local lease = 'lease:' .. ARGV[9]",
  "if redis.call('HGET', KEYS[4], lease) ~= ARGV[10] then return 0 end",
  "redis.call('HDEL', KEYS[4], lease)",
  "local finishedAt = tonumber(ARGV[3]) or 0",
  "-- 任务可能已被 removeJob 原子删除：绝不复活已移除的任务记录",
  "if redis.call('HEXISTS', KEYS[1], ARGV[1]) == 1 then",
  "  redis.call('HSET', KEYS[1], ARGV[1], ARGV[2])",
  "  redis.call('ZADD', KEYS[2], finishedAt, ARGV[1])",
  "  evictTerminal(KEYS[1], KEYS[2], finishedAt, tonumber(ARGV[5]) or 10000, tonumber(ARGV[6]) or 0)",
  "end",
  "local dlqEntryId = redis.call('XADD', KEYS[3], 'MAXLEN', '~', ARGV[7], '*', 'jobId', ARGV[1], 'record', ARGV[4])",
  "if KEYS[6] then redis.call('HSET', KEYS[6], ARGV[1], dlqEntryId) end",
  "redis.call('HINCRBY', KEYS[4], 'failed', 1)",
  "redis.call('HINCRBY', KEYS[4], 'active', -1)",
  "redis.call('XACK', KEYS[5], ARGV[8], ARGV[9])",
  "redis.call('XDEL', KEYS[5], ARGV[9])",
  "return 1",
].join("\n");

/** 任务移除原子 Lua 脚本：原子删除 Hash / delayed ZSET / completed ZSET / 去重键。 */
export const REMOVE_JOB_LUA = [
  "local raw = redis.call('HGET', KEYS[1], ARGV[1])",
  "if not raw then return nil end",
  "redis.call('HDEL', KEYS[1], ARGV[1])",
  "redis.call('ZREM', KEYS[2], ARGV[1])",
  "redis.call('ZREM', KEYS[3], ARGV[1])",
  "local job = cjson.decode(raw)",
  "if type(job.deduplicationKey) == 'string' then",
  "  redis.call('DEL', ARGV[2] .. job.deduplicationKey)",
  "end",
  "return 1",
].join("\n");

/** 死信重放原子 Lua 脚本：校验并原子摘除 `dlq:index` 与 DLQ 流条目、重置状态并投递回主 Stream，杜绝并发重放导致的重复执行。 */
export const REPLAY_DEAD_LETTER_LUA = [
  "local entryId = redis.call('HGET', KEYS[2], ARGV[1])",
  "if not entryId or entryId == '' then return 0 end",
  "local entries = redis.call('XRANGE', KEYS[1], entryId, entryId, 'COUNT', 1)",
  "redis.call('HDEL', KEYS[2], ARGV[1])",
  "if #entries == 0 then return 0 end",
  "local fields = entries[1][2]",
  "local recordJson = nil",
  "for i = 1, #fields, 2 do",
  "  if fields[i] == 'record' then recordJson = fields[i + 1]; break end",
  "end",
  "if not recordJson then return 0 end",
  "redis.call('XDEL', KEYS[1], entryId)",
  "local record = cjson.decode(recordJson)",
  "local existingRaw = redis.call('HGET', KEYS[3], ARGV[1])",
  "local existing = existingRaw and cjson.decode(existingRaw) or nil",
  "local replayed = {",
  "  id = record.id,",
  "  queue = record.queue,",
  "  name = record.name,",
  "  payload = record.payload,",
  "  headers = record.headers,",
  "  attempt = 0,",
  "  maxAttempts = record.maxAttempts,",
  "  delay = 0,",
  "  createdAt = record.createdAt,",
  "  availableAt = tonumber(ARGV[2]) or 0,",
  "  status = 'waiting',",
  "}",
  "if existing then",
  "  if existing.backoff ~= nil then replayed.backoff = existing.backoff end",
  "  if existing.timeout ~= nil then replayed.timeout = existing.timeout end",
  "  if existing.deduplicationKey ~= nil then replayed.deduplicationKey = existing.deduplicationKey end",
  "  if existing.driverOptions ~= nil then replayed.driverOptions = existing.driverOptions end",
  "end",
  "redis.call('ZREM', KEYS[4], ARGV[1])",
  "redis.call('HSET', KEYS[3], ARGV[1], cjson.encode(replayed))",
  "redis.call('XADD', KEYS[5], '*', 'jobId', ARGV[1])",
  "return 1",
].join("\n");

export const PROMOTE_DELAYED_SCRIPT = compileLuaScript(PROMOTE_DELAYED_LUA);
export const START_JOB_SCRIPT = compileLuaScript(START_JOB_LUA);
export const ACK_JOB_SCRIPT = compileLuaScript(ACK_JOB_LUA);
export const ENQUEUE_JOB_SCRIPT = compileLuaScript(ENQUEUE_JOB_LUA);
export const ENQUEUE_BATCH_SCRIPT = compileLuaScript(ENQUEUE_BATCH_LUA);
export const REQUEUE_JOB_SCRIPT = compileLuaScript(REQUEUE_JOB_LUA);
export const DEAD_LETTER_JOB_SCRIPT = compileLuaScript(DEAD_LETTER_JOB_LUA);
export const REMOVE_JOB_SCRIPT = compileLuaScript(REMOVE_JOB_LUA);
export const REPLAY_DEAD_LETTER_SCRIPT = compileLuaScript(REPLAY_DEAD_LETTER_LUA);
