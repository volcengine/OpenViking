local source, state = KEYS[1], KEYS[2]
local item, operation = ARGV[1], ARGV[2]
if #item == 0 then return redis.error_reply('invalid_identity') end
expect_type(source, 'zset')
expect_type(state, 'hash')
local max_due = math.floor(MAX_INT / 60000) * 60000
local value = integer_arg(ARGV[3], 0, max_due)
local now = now_ms()
local fields = redis.call('HMGET', state, 'first_due', 'last_due', 'cooldown_until')
local first = tonumber(fields[1])
local last = tonumber(fields[2])
local cooldown = tonumber(fields[3]) or 0

-- Source scores must lie beyond the publisher's current window.
local function schedule(due)
    local accepted = math.max(due, now + 1)
    redis.call('ZADD', source, decimal(accepted), item)
    return accepted
end

if operation == 'report' then
    -- A report ordered after begin must survive that scan, including when the
    -- supplied deadline has already passed on this Redis node.
    local reported = math.max(value, now + 1)
    local earliest = math.min(first or reported, reported)
    local latest = math.max(last or reported, reported)
    redis.call('HSET', state, 'first_due', decimal(earliest), 'last_due', decimal(latest))
    redis.call('PERSIST', state)
    local due = math.max(earliest, cooldown)
    -- An unchanged deadline may already be in a published bucket. Adding it
    -- back to the source would publish duplicates while waiting for its callback.
    if not first or due < math.max(first, cooldown) then
        return schedule(due)
    end
    return tonumber(redis.call('ZSCORE', source, item)) or due
end

if operation == 'begin' then
    if not first then return 0 end
    local due = math.max(first, cooldown)
    if due > now then
        schedule(due)
        return 0
    end
    return now
end

if operation ~= 'complete' and operation ~= 'failed' then
    return redis.error_reply('invalid_report')
end
if not first then return 0 end
cooldown = now + 3600000
redis.call('HSET', state, 'cooldown_until', decimal(cooldown))
if operation == 'failed' then
    return schedule(math.max(first, cooldown))
end
if last > value then
    redis.call('HSET', state, 'first_due', decimal(last))
    return schedule(math.max(last, cooldown))
end
redis.call('HDEL', state, 'first_due', 'last_due')
redis.call('ZREM', source, item)
redis.call('PEXPIREAT', state, decimal(cooldown))
return 0
