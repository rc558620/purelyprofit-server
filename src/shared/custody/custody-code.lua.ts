// 客存取件码与核销令牌原子脚本（Redis Lua）
//
// 单独成文件便于脚本审阅与单测比对；执行入口仍是 CustodyCodeService / custody-verify-token.ts。

/**
 * 「换码」原子脚本：解绑旧码 → 作废旧码 → 清除旧取消墓碑 → 抢占新码 → 绑定存单，一次 RTT 完成。
 *
 * 两条边界都在脚本里判定：
 * 1. **旧码不存在**（首次出码 / 绑定已过期）：跳过清理，直接签发；
 * 2. **旧码归属他人**：只有码载荷里的 custodyOrderId 与本单一致才 DEL，
 *    否则只丢弃绑定指针，绝不删除别人的码。
 *
 * KEYS[2]（取消墓碑）在换码时一并清除：会员重新出码代表开启新的出码/核销周期，
 * 新周期内签发的核销令牌若遇事务回滚，需要允许走令牌补偿恢复。
 */
export const ISSUE_PICKUP_CODE_REPLACING_LUA = `
local orderKey = KEYS[1]
local revokedKey = KEYS[2]
local codePrefix = ARGV[1]
local orderId = ARGV[2]
local payload = ARGV[3]
local expiresAt = ARGV[4]
local ttl = tonumber(ARGV[5])

redis.call('DEL', revokedKey)

local previous = redis.call('GET', orderKey)
if previous then
  local ok, decoded = pcall(cjson.decode, previous)
  if ok and type(decoded) == 'table' and decoded['code'] then
    local previousKey = codePrefix .. decoded['code']
    local rawPrevious = redis.call('GET', previousKey)
    if rawPrevious then
      local pOk, pDecoded = pcall(cjson.decode, rawPrevious)
      if pOk and type(pDecoded) == 'table'
        and tostring(pDecoded['custodyOrderId']) == orderId then
        redis.call('DEL', previousKey)
      end
    end
  end
end

local picked = nil
for index = 6, #ARGV do
  if redis.call('EXISTS', codePrefix .. ARGV[index]) == 0 then
    picked = ARGV[index]
    break
  end
end

if not picked then
  redis.call('DEL', orderKey)
  return nil
end

redis.call('SET', codePrefix .. picked, payload, 'EX', ttl)
redis.call('SET', orderKey, cjson.encode({ code = picked, expiresAt = expiresAt }), 'EX', ttl)
return picked
`;

/**
 * 「取消取件码」原子脚本：吊销本单未消费核销令牌 → 作废绑定码并校验归属 → 删绑定 → 写取消墓碑。
 *
 * 修复原「读绑定 → 删码 → 解绑」三次往返与并发换码交错的两个缺陷：
 * 1. 不再先读后删中间态交错，新绑定不会被误删、孤儿码不会残留；
 * 2. 取消后已发给店员但尚未消费的 verifyToken 一并删除（原先取消后 300 秒内仍可核销）；
 * 3. 写入墓碑键，防止此刻正在 DB 事务中的失败核销在回滚补偿时把令牌复活。
 */
export const CANCEL_PICKUP_CODE_ATOMIC_LUA = `
local orderKey = KEYS[1]
local codePrefix = ARGV[1]
local orderId = ARGV[2]
local verifyTokenPrefix = ARGV[3]
local verifySetKey = ARGV[4]
local revokedKey = ARGV[5]
local ttl = tonumber(ARGV[6])

local tokens = redis.call('SMEMBERS', verifySetKey)
for _, token in ipairs(tokens) do
  local tokenKey = verifyTokenPrefix .. token
  local rawToken = redis.call('GET', tokenKey)
  if rawToken then
    local tOk, tDecoded = pcall(cjson.decode, rawToken)
    if tOk and type(tDecoded) == 'table'
      and tostring(tDecoded['custodyOrderId']) == orderId then
      redis.call('DEL', tokenKey)
    end
  end
end
redis.call('DEL', verifySetKey)

local previous = redis.call('GET', orderKey)
if previous then
  local ok, decoded = pcall(cjson.decode, previous)
  if ok and type(decoded) == 'table' and decoded['code'] then
    local previousKey = codePrefix .. decoded['code']
    local rawPrevious = redis.call('GET', previousKey)
    if rawPrevious then
      local pOk, pDecoded = pcall(cjson.decode, rawPrevious)
      if pOk and type(pDecoded) == 'table'
        and tostring(pDecoded['custodyOrderId']) == orderId then
        redis.call('DEL', previousKey)
      end
    end
  end
end
redis.call('DEL', orderKey)

redis.call('SET', revokedKey, '1', 'EX', ttl)
return 1
`;

/**
 * 核销令牌补偿恢复脚本（用于确认取出 GETDEL 令牌后 DB 事务回滚的场景）。
 *
 * 只有取消墓碑不存在时才写回令牌并重新登记进存单令牌集合；
 * 若会员在事务执行期间已主动取消取件码（墓碑已置位），绝不复活已吊销的令牌。
 */
export const RESTORE_VERIFY_TOKEN_LUA = `
if redis.call('EXISTS', KEYS[2]) == 1 then
  return 0
end
redis.call('SET', KEYS[1], ARGV[1], 'EX', tonumber(ARGV[2]))
redis.call('SADD', KEYS[3], ARGV[3])
redis.call('EXPIRE', KEYS[3], tonumber(ARGV[2]))
return 1
`;
