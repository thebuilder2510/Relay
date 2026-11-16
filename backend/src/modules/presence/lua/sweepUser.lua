local userConnsKey = KEYS[1]
local activeUsersKey = KEYS[2]

local userId = ARGV[1]
local connKeyPrefix = ARGV[2]
local leaseTtlSeconds = tonumber(ARGV[3] or 75)
local companionBufferSeconds = tonumber(ARGV[4] or 15)
local companionTtl = leaseTtlSeconds + companionBufferSeconds

-- 1. Redis TIME authority
local timeRes = redis.call('TIME')
local nowMs = tonumber(timeRes[1]) * 1000 + math.floor(tonumber(timeRes[2]) / 1000)

-- 2. Precondition check: Candidate in active_users must exist and score <= nowMs
local activeScore = redis.call('ZSCORE', activeUsersKey, userId)
if not activeScore or tonumber(activeScore) > nowMs then
  return {0, (activeScore and 1 or 0), 'PRECONDITION_FAILED', 0, 0}
end

local opPerf = 0

-- 3. Find all expired connections in userConnsKey
local expiredConns = redis.call('ZRANGEBYSCORE', userConnsKey, '-inf', nowMs)

-- 4. Check companion keys for each expired connection and delete only if owned by userId
for _, cId in ipairs(expiredConns) do
  local cKey = connKeyPrefix .. cId
  local cOwner = redis.call('GET', cKey)
  if cOwner == userId then
    redis.call('DEL', cKey)
    opPerf = 1
  end
end

-- 5. Prune all expired connections from userConnsKey
local prunedCount = redis.call('ZREMRANGEBYSCORE', userConnsKey, '-inf', nowMs)
if prunedCount > 0 then
  opPerf = 1
end

-- 6. Check remaining connections
local remainingValid = redis.call('ZRANGEBYSCORE', userConnsKey, '(' .. nowMs, '+inf', 'WITHSCORES')
if #remainingValid > 0 then
  -- Valid connections remain: reschedule candidate in active_users to maxValid
  local maxValidRes = redis.call('ZREVRANGE', userConnsKey, 0, 0, 'WITHSCORES')
  local maxValid = tonumber(maxValidRes[2])
  redis.call('ZADD', activeUsersKey, maxValid, userId)
  redis.call('EXPIRE', userConnsKey, companionTtl)
  opPerf = 1
  return {opPerf, 1, 'RESCHEDULED_VALID', maxValid, 0}
else
  -- No valid connections remain: cleanly sweep user offline
  redis.call('ZREM', activeUsersKey, userId)
  redis.call('DEL', userConnsKey)
  opPerf = 1
  return {opPerf, 0, 'SWEPT_OFFLINE', 0, 0}
end
