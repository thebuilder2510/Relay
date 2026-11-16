local userConnsKey = KEYS[1]
local connKey = KEYS[2]
local activeUsersKey = KEYS[3]

local userId = ARGV[1]
local connId = ARGV[2]
local leaseTtlSeconds = tonumber(ARGV[3])
local companionBufferSeconds = tonumber(ARGV[4])
local companionTtl = leaseTtlSeconds + companionBufferSeconds

-- 1. Redis TIME authority
local timeRes = redis.call('TIME')
local nowMs = tonumber(timeRes[1]) * 1000 + math.floor(tonumber(timeRes[2]) / 1000)

-- 2. Companion key ownership check
local existingOwner = redis.call('GET', connKey)
if existingOwner and existingOwner ~= userId then
  return {0, 0, 'OWNERSHIP_CONFLICT', 0, 0}
end

-- 3. Check online status before removal
local validCountBefore = redis.call('ZCOUNT', userConnsKey, '(' .. nowMs, '+inf')
local wasOnline = (validCountBefore > 0)

-- 4. Check target connection lease
local connScore = redis.call('ZSCORE', userConnsKey, connId)
local opPerf = 0

local isMissingOrExpired = (not connScore or tonumber(connScore) <= nowMs)

if isMissingOrExpired then
  -- Target is missing or expired:
  -- Delete companion key if it belongs to the user being processed
  if existingOwner == userId then
    redis.call('DEL', connKey)
    opPerf = 1
  end

  -- If the expired target was in userConnsKey, remove it
  if connScore then
    redis.call('ZREM', userConnsKey, connId)
    opPerf = 1
  end

  -- Check remaining valid connections
  local remainingValid = redis.call('ZRANGEBYSCORE', userConnsKey, '(' .. nowMs, '+inf', 'WITHSCORES')
  if #remainingValid > 0 then
    -- Other valid connections exist: reconcile active_users to maxValid
    local maxValidRes = redis.call('ZREVRANGE', userConnsKey, 0, 0, 'WITHSCORES')
    local maxValid = tonumber(maxValidRes[2])
    redis.call('ZADD', activeUsersKey, maxValid, userId)
    opPerf = 1
    return {opPerf, 1, 'NOT_FOUND_OR_EXPIRED', 0, 0}
  else
    -- No valid connections remain.
    local remainingCount = redis.call('ZCARD', userConnsKey)
    if remainingCount > 0 then
      -- Expired candidate exists: preserve in active_users for sweeper
      local maxExpiredRes = redis.call('ZREVRANGE', userConnsKey, 0, 0, 'WITHSCORES')
      if #maxExpiredRes > 1 then
        redis.call('ZADD', activeUsersKey, tonumber(maxExpiredRes[2]), userId)
        opPerf = 1
      end
      local transition = wasOnline and 1 or 0
      return {opPerf, 0, 'NOT_FOUND_OR_EXPIRED', 0, transition}
    else
      -- Clean zero connections: remove from active_users
      local zremCount = redis.call('ZREM', activeUsersKey, userId)
      if zremCount > 0 then
        opPerf = 1
      end
      redis.call('DEL', userConnsKey)
      opPerf = 1
      local transition = wasOnline and 1 or 0
      return {opPerf, 0, 'NOT_FOUND_OR_EXPIRED', 0, transition}
    end
  end
end

-- 5. Target connection is VALID (connScore > nowMs)
redis.call('ZREM', userConnsKey, connId)
opPerf = 1

if existingOwner == userId then
  redis.call('DEL', connKey)
  opPerf = 1
end

-- Prune any expired connections
redis.call('ZREMRANGEBYSCORE', userConnsKey, '-inf', nowMs)

-- Check remaining valid connections
local remainingValid = redis.call('ZRANGEBYSCORE', userConnsKey, '(' .. nowMs, '+inf', 'WITHSCORES')
if #remainingValid > 0 then
  local maxValidRes = redis.call('ZREVRANGE', userConnsKey, 0, 0, 'WITHSCORES')
  local maxValid = tonumber(maxValidRes[2])
  redis.call('ZADD', activeUsersKey, maxValid, userId)
  redis.call('EXPIRE', userConnsKey, companionTtl)
  return {1, 1, 'REMOVED', 0, 0}
else
  local remainingCount = redis.call('ZCARD', userConnsKey)
  if remainingCount > 0 then
    local maxExpiredRes = redis.call('ZREVRANGE', userConnsKey, 0, 0, 'WITHSCORES')
    if #maxExpiredRes > 1 then
      redis.call('ZADD', activeUsersKey, tonumber(maxExpiredRes[2]), userId)
    end
    local transition = wasOnline and 1 or 0
    return {1, 0, 'REMOVED', 0, transition}
  else
    redis.call('ZREM', activeUsersKey, userId)
    redis.call('DEL', userConnsKey)
    local transition = wasOnline and 1 or 0
    return {1, 0, 'REMOVED', 0, transition}
  end
end
