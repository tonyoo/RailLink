local ARRAY = {}
local ORDERED = {}

local M = {}

-- Non-allocating accessors for pcall (a closure per call is garbage the game thread has to collect).
local function index_of(o, k) return o[k] end
local function is_valid_call(o) return o:IsValid() end
local function address_call(o) return o:GetAddress() end

function M.arr(list)
    return setmetatable(list or {}, ARRAY)
end

function M.omap(kvs)
    return setmetatable({ kvs = kvs or {} }, ORDERED)
end

function M.is_array(v)
    return type(v) == "table" and getmetatable(v) == ARRAY
end

function M.is_omap(v)
    return type(v) == "table" and getmetatable(v) == ORDERED
end

function M.log(msg)
    if M._log then M._log(msg) end
end

function M.set_log(fn)
    M._log = fn
end

function M.safe_name(obj)
    local ok, n = pcall(function() return obj:GetFullName() end)
    return ok and tostring(n) or ""
end

function M.is_real(obj)
    if not obj then return false end
    local ok, valid = pcall(is_valid_call, obj)
    if not ok or not valid then return false end
    local name = M.safe_name(obj)
    if name:find("Default__", 1, true) or name:find("REINST_", 1, true) or name:find("SKEL_", 1, true) then
        return false
    end
    return true
end

function M.id_of(obj)
    local ok, addr = pcall(address_call, obj)
    if not ok or addr == nil then return nil end
    if type(addr) == "number" then
        return string.format("%X", addr)
    end
    return tostring(addr)
end

function M.class_name(obj)
    local ok, n = pcall(function() return obj:GetClass():GetFName():ToString() end)
    if ok and n ~= nil then return tostring(n) end
    return ""
end

function M.read(obj, name)
    if not obj then return nil end
    local ok, v = pcall(index_of, obj, name)
    if ok then return v end
    return nil
end

-- IsValid only (no GetFullName). For objects that are known to be real, such as a coupled car.
function M.alive(obj)
    if not obj then return false end
    local ok, valid = pcall(is_valid_call, obj)
    return ok and valid and true or false
end

-- Id of the actor a property points at, or nil. Same result as id_of(child(obj, name)) for a coupled car,
-- without the GetFullName string that child() builds for every link on every tick.
function M.link_id(obj, name)
    local v = M.read(obj, name)
    if not M.alive(v) then return nil end
    return M.id_of(v)
end

function M.read_number(obj, name)
    local v = M.read(obj, name)
    if type(v) == "number" then return v end
    return tonumber(v)
end

function M.read_bool(obj, name)
    local v = M.read(obj, name)
    if type(v) == "boolean" then return v end
    if type(v) == "number" then return v ~= 0 end
    return false
end

function M.read_text(obj, name)
    local v = M.read(obj, name)
    if v == nil then return "" end
    if type(v) == "string" then return v end
    local ok, s = pcall(function() return v:ToString() end)
    if ok and s ~= nil then return tostring(s) end
    return ""
end

function M.read_enum(obj, name)
    local v = M.read(obj, name)
    if type(v) == "number" then return v end
    if type(v) == "string" then return v end
    if v == nil then return nil end
    local ok, n = pcall(function() return v:get() end)
    if ok and type(n) == "number" then return n end
    local ok2, s = pcall(function() return v:ToString() end)
    if ok2 and s ~= nil and tostring(s) ~= "" then return tostring(s) end
    return nil
end

function M.child(obj, name)
    local v = M.read(obj, name)
    if M.is_real(v) then return v end
    return nil
end

local function comps(v)
    if v == nil then return nil end
    local function one(key)
        local ok, n = pcall(function() return v[key] end)
        if ok and type(n) == "number" then return n end
        return nil
    end
    local x, y, z = one("X"), one("Y"), one("Z")
    if x == nil then return nil end
    return x, y or 0, z or 0
end

-- XZX-65: a destroyed actor must never reach a reflected UFunction (native crash, pcall cannot catch it).
local function gone(obj)
    return obj == nil or not M.alive(obj)
end

function M.actor_pos(obj)
    if gone(obj) then return nil end
    local ok, loc = pcall(function() return obj:K2_GetActorLocation() end)
    if ok then
        local x, y, z = comps(loc)
        if x ~= nil then return x, y, z end
    end
    ok, loc = pcall(function() return obj:GetActorLocation() end)
    if ok then
        return comps(loc)
    end
    return nil
end

function M.actor_yaw(obj)
    if gone(obj) then return nil end
    local ok, rot = pcall(function() return obj:K2_GetActorRotation() end)
    if not ok then
        ok, rot = pcall(function() return obj:GetActorRotation() end)
    end
    if not ok or rot == nil then return nil end
    local ok2, yaw = pcall(function() return rot.Yaw end)
    if ok2 and type(yaw) == "number" then return yaw end
    return nil
end

-- Yaw and pitch from ONE rotation read (actor_yaw + actor_pitch read the rotation twice). nil, nil if unreadable.
function M.actor_yaw_pitch(obj)
    if gone(obj) then return nil, nil end
    local ok, rot = pcall(function() return obj:K2_GetActorRotation() end)
    if not ok or rot == nil then
        ok, rot = pcall(function() return obj:GetActorRotation() end)
    end
    if not ok or rot == nil then return nil, nil end
    local ok1, yaw = pcall(index_of, rot, "Yaw")
    local ok2, pitch = pcall(index_of, rot, "Pitch")
    if not (ok1 and type(yaw) == "number") then yaw = nil end
    if not (ok2 and type(pitch) == "number") then pitch = nil end
    return yaw, pitch
end

-- Actor pitch in degrees (positive = nose up), from the same rotation read as actor_yaw. nil if unreadable.
function M.actor_pitch(obj)
    if gone(obj) then return nil end
    local ok, rot = pcall(function() return obj:K2_GetActorRotation() end)
    if not ok or rot == nil then
        ok, rot = pcall(function() return obj:GetActorRotation() end)
    end
    if not ok or rot == nil then return nil end
    local ok2, pitch = pcall(function() return rot.Pitch end)
    if ok2 and type(pitch) == "number" then return pitch end
    return nil
end

-- Optional bool: nil (omitted) when the property is missing, unlike read_bool which returns false.
function M.read_bool_opt(obj, name)
    local v = M.read(obj, name)
    if type(v) == "boolean" then return v end
    return nil
end

function M.prop_xyz(obj, name)
    return comps(M.read(obj, name))
end

function M.find_all(class_name)
    local ok, list = pcall(FindAllOf, class_name)
    if not ok or list == nil then return {} end
    local out = {}
    if type(list) == "table" then
        for _, obj in ipairs(list) do
            if M.is_real(obj) then out[#out + 1] = obj end
        end
        return out
    end
    local ok_n, n = pcall(function() return list:GetArrayNum() end)
    if ok_n and type(n) == "number" then
        for i = 1, n do
            local ok_i, obj = pcall(function() return list[i] end)
            if ok_i and M.is_real(obj) then out[#out + 1] = obj end
        end
    end
    return out
end

function M.find_first(names)
    for _, name in ipairs(names) do
        local list = M.find_all(name)
        if #list > 0 then return list, name end
    end
    return {}, nil
end

function M.each(list, fn, cap)
    local out = M.arr({})
    local n = #list
    if cap and n > cap then n = cap end
    for i = 1, n do
        local ok, item = pcall(fn, list[i])
        if ok and item ~= nil then out[#out + 1] = item end
    end
    return out, #list
end

return M
