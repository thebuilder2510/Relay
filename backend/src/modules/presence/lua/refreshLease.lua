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

-- 3. Locate target connection lease in userConnsKey
local connScore = redis.call('ZSCORE', userConnsKey, connId)

-- Case A: Target lease is missing
if not connScore then
  -- Target-lease fencing: do NOT recreate target lease. Do NOT restore companion key.
  -- Check if other valid connection leases exist in userConnsKey
  local validConns = redis.call('ZRANGEBYSCORE', userConnsKey, '(' .. nowMs, '+inf', 'WITHSCORES')
  if #validConns > 0 then
    -- Other valid connections exist: reconcile active_users to maxValid
    local maxValidRes = redis.call('ZREVRANGE', userConnsKey, 0, 0, 'WITHSCORES')
    local maxValid = tonumber(maxValidRes[2])
    redis.call('ZADD', activeUsersKey, maxValid, userId)
    return {1, 1, 'MISSING_LEASE', 0, 0}
  else
    -- No valid connections exist.
    -- If expired connections remain in userConnsKey, preserve candidate in active_users
    local anyConns = redis.call('ZCARD', userConnsKey)
    if anyConns > 0 then
      local maxExpiredRes = redis.call('ZREVRANGE', userConnsKey, 0, 0, 'WITHSCORES')
      if #maxExpiredRes > 1 then
        redis.call('ZADD', activeUsersKey, tonumber(maxExpiredRes[2]), userId)
        return {1, 0, 'MISSING_LEASE', 0, 0}
      end
    end
    return {0, 0, 'MISSING_LEASE', 0, 0}
  end
end

-- Case B: Target lease exists but is EXPIRED
local scoreNum = tonumber(connScore)
if scoreNum <= nowMs then
  -- Target-lease fencing: do NOT extend expired target lease. Do NOT restore companion key.
  local validConns = redis.call('ZRANGEBYSCORE', userConnsKey, '(' .. nowMs, '+inf', 'WITHSCORES')
  if #validConns > 0 then
    -- Other valid connections exist: reconcile active_users to maxValid
    local maxValidRes = redis.call('ZREVRANGE', userConnsKey, 0, 0, 'WITHSCORES')
    local maxValid = tonumber(maxValidRes[2])
    redis.call('ZADD', activeUsersKey, maxValid, userId)
    return {1, 1, 'EXPIRED_LEASE', 0, 0}
  else
    -- No valid connections exist: preserve expired candidate in active_users for sweeper
    redis.call('ZADD', activeUsersKey, scoreNum, userId)
    return {1, 0, 'EXPIRED_LEASE', 0, 0}
  end
end

-- Case C: Target lease is VALID
local leaseExpiryMs = nowMs + leaseTtlSeconds * 1000

-- Prune expired connections
redis.call('ZREMRANGEBYSCORE', userConnsKey, '-inf', nowMs)

-- Extend target connection lease
redis.call('ZADD', userConnsKey, leaseExpiryMs, connId)
redis.call('EXPIRE', userConnsKey, companionTtl)

-- Restore or refresh companion key
redis.call('SET', connKey, userId, 'EX', companionTtl)

-- Reconcile active_users to maxValid
local maxValidRes = redis.call('ZREVRANGE', userConnsKey, 0, 0, 'WITHSCORES')
local maxValid = leaseExpiryMs
if maxValidRes and #maxValidRes > 1 then
  maxValid = tonumber(maxValidRes[2])
end
redis.call('ZADD', activeUsersKey, maxValid, userId)

return {1, 1, 'REFRESHED', leaseExpiryMs, 0}
