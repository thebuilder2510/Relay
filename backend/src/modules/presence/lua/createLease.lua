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
local leaseExpiryMs = nowMs + leaseTtlSeconds * 1000

-- 2. Companion key ownership check
local existingOwner = redis.call('GET', connKey)
if existingOwner and existingOwner ~= userId then
  return {0, 0, 'OWNERSHIP_CONFLICT', 0, 0}
end

-- 3. Check online status before any mutations (source of truth is unexpired connection leases)
local validCount = redis.call('ZCOUNT', userConnsKey, '(' .. nowMs, '+inf')
local wasOnline = (validCount > 0)

-- Check if duplicate connection ID was already present and valid
local existingScore = redis.call('ZSCORE', userConnsKey, connId)
local isDuplicate = (existingScore ~= false and tonumber(existingScore) > nowMs)

-- 4. Prune expired connections from userConnsKey
redis.call('ZREMRANGEBYSCORE', userConnsKey, '-inf', nowMs)

-- 5. Add / extend target connection lease in userConnsKey
redis.call('ZADD', userConnsKey, leaseExpiryMs, connId)
redis.call('EXPIRE', userConnsKey, companionTtl)

-- 6. Set companion key with TTL
redis.call('SET', connKey, userId, 'EX', companionTtl)

-- 7. Compute max valid connection expiry for this user
local maxValidRes = redis.call('ZREVRANGE', userConnsKey, 0, 0, 'WITHSCORES')
local maxValid = leaseExpiryMs
if maxValidRes and #maxValidRes > 1 then
  maxValid = tonumber(maxValidRes[2])
end

-- 8. Reconcile active_users global index
redis.call('ZADD', activeUsersKey, maxValid, userId)

-- 9. Transition: 1 if offline-to-online transition occurred (user was not online), 0 otherwise
local transition = wasOnline and 0 or 1
local status = isDuplicate and 'COALESCED_DUPLICATE' or 'CREATED'

return {1, 1, status, leaseExpiryMs, transition}
