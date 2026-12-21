local SPLINE_TYPES = {
    [0] = "None",
    [1] = "Ballast",
    [2] = "Bridge",
    [3] = "Bumper",
    [4] = "Crossing",
    [5] = "Switch",
    [6] = "Track",
    [7] = "Tunnel",
}

local FREIGHT_NAMES = {
    [0] = "None",
    [1] = "Lumber",
    [2] = "Log",
    [3] = "FireWood",
    [4] = "CordWood",
    [5] = "Coal",
    [6] = "CrudeOil",
    [7] = "OilBarrel",
    [8] = "IronOre",
    [9] = "RawIron",
    [10] = "Rail",
    [11] = "Beam",
    [12] = "Water",
    [13] = "Sand",
    [14] = "SteelPipe",
    [15] = "CrateTools",
    [16] = "SeedPallet",
    [17] = "StrawBale",
    [18] = "Grain",
    [19] = "Cattle",
    [20] = "Meat",
    [21] = "DrinkingWater",
    [22] = "GoldOre",
    [23] = "RefinedGold",
    [24] = "GoldIngot",
}

local GM_CLASSES = { "arrGameModeBase", "ARRGameModeBase", "arrGameMode", "ARRGameMode" }
local FRAME_CLASSES = { "Framecar", "AFramecar" }
local PLAYER_CLASSES = { "SCharacter", "ASCharacter" }
local TRACK_CLASSES = { "SplineTrack", "ASplineTrack" }
local INDUSTRY_CLASSES = { "Industry", "AIndustry" }
local TURNTABLE_CLASSES = { "Turntable", "ATurntable" }
local CRANE_CLASSES = { "Crane", "ACrane" }
local WATER_CLASSES = { "WaterTower", "AWaterTower" }
local SAND_CLASSES = { "SandHouse", "ASandHouse" }

local STORAGE_SLOTS = {
    { "educt", "mystorageeducts1" },
    { "educt", "mystorageeducts2" },
    { "educt", "mystorageeducts3" },
    { "educt", "mystorageeducts4" },
    { "product", "mystorageproducts1" },
    { "product", "mystorageproducts2" },
    { "product", "mystorageproducts3" },
    { "product", "mystorageproducts4" },
}

local CRANE_SLOTS = { "Mycrane1", "Mycrane2", "Mycrane3" }
-- XZX-49: chutes (coal mine, iron ore mine, coal tower ...) hang off AStorage and AIndustry the same way.
local CHUTE_SLOTS = { "Mychute1", "Mychute2", "Mychute3", "Mychute4" }

-- AFreight keeps one capacity per cargo (MaxFreight<Name>); maxfreight is the generic fallback.
local FREIGHT_MAX_FIELDS = {
    Log = "MaxFreightLogs", SteelPipe = "MaxFreightSteelPipes", CrudeOil = "MaxFreightCrudeOil",
    IronOre = "MaxFreightIronOre", Coal = "MaxFreightCoal", CrateTools = "MaxFreightCrateTool",
    Rail = "MaxFreightRail", RawIron = "MaxFreightRawIron", Lumber = "MaxFreightLumber",
    CordWood = "MaxFreightCordwood", OilBarrel = "MaxFreightOilBarrel", SeedPallet = "MaxFreightSeedPallets",
    StrawBale = "MaxFreightStrawBale", Grain = "MaxFreightGrain", Water = "MaxFreightWater",
    Cattle = "MaxFreightCattle", Meat = "MaxFreightMeat", GoldOre = "MaxFreightGoldOre",
    RefinedGold = "MaxFreightRefinedGold", GoldIngot = "MaxFreightGoldIngots",
}
local HOLDS_CAP = 16

return function(config, util, ipc)
    local state = {
        boot_id = "",
        seq = 0,
        track_seq = 0,
        world_loaded_at = os.time(),
        last_gm_addr = nil,
        last_gm_name = "",
        matched = {},
        last_log_at = 0,
        last_track_count = -1,
        snapshot_mode = "",
        capped = {},
        load_token = 0,   -- increments on LoadMap and when the game mode name changes (a new world or save)
        -- XZX-32 caches (all cleared by reset_caches on a new load)
        export_n = 0,         -- live export counter
        frame_cache = {},     -- id -> { S = static fields of a plain car, next = tick to re-read, seen = tick }
        load_cache = {},      -- XZX-46: car class -> { list = LoadableFreight names, caps = omap cargo -> capacity, next = export }
        crane_cache = {},     -- XZX-46: crane id -> { ray = RayCastOffsetForward, capmax = CraneLoadCapacityMax }
        chute_cache = {},     -- XZX-49: chute id -> { cls, ftype, yaw_on, pitch_on, storage, endc }
        frame_stagger = 0,
        frames_list = nil, frames_cls = nil, frames_next = 0,
        gm = nil, gm_n = 0,
        group = nil, group_at = 0,     -- industries / facilities / turntables / players, re-read every industry_interval_seconds
        switch_objs = nil,             -- switch tracks found by the last full track pass
        track_job = nil,               -- chunked track export in progress
        ema_ms = 0, last_ms = 0,
    }

    local function new_boot()
        local s = {}
        for i = 1, 16 do
            s[i] = string.format("%x", math.random(0, 15))
        end
        state.boot_id = table.concat(s) .. "-" .. tostring(os.time())
        state.seq = 0
        state.track_seq = 0
    end
    new_boot()

    local function world_of(gm)
        local ok, n = pcall(function() return gm:GetWorld():GetFullName() end)
        return ok and tostring(n) or ""
    end

    local function level_of(world)
        return world:match("([^/%\\]+)%.%1") or ""
    end

    local function is_menu_name(name)
        local lower = name:lower()
        for _, p in ipairs(config.skip_world_patterns) do
            if lower:find(p:lower(), 1, true) then return true end
        end
        return false
    end

    local function find_game_mode()
        for _, cls in ipairs(GM_CLASSES) do
            local list = util.find_all(cls)
            if #list > 0 then return list[1], cls end
        end
        return nil, nil
    end

    local function looks_like_host(gm)
        local ok, mode = pcall(function() return gm:GetWorld():GetNetMode() end)
        if not ok or mode == nil then return true end
        local n = tonumber(mode)
        if n ~= nil then return n ~= 3 end
        local s = tostring(mode):lower()
        if s:find("client", 1, true) and not s:find("listen", 1, true) then return false end
        return true
    end

    local function freight_name(v)
        if type(v) == "number" then return FREIGHT_NAMES[v] or tostring(v) end
        if type(v) == "string" and v ~= "" then return v end
        return nil
    end

    -- An enum element read out of a TArray: a number, or a wrapper with get(). Never throws.
    local function enum_value(v)
        if type(v) == "number" or type(v) == "string" then return v end
        if v == nil then return nil end
        local ok, n = pcall(function() return v:get() end)
        if ok and type(n) == "number" then return n end
        return nil
    end

    -- Names from a TArray<EFreightType> property (AStorage.HoldableFreightTypes). Read-only, every access pcall'd.
    local function freight_list(obj, prop)
        local out = util.arr({})
        local list = util.read(obj, prop)
        if list == nil then return out end
        local ok, n = pcall(function() return list:GetArrayNum() end)
        if not ok or type(n) ~= "number" then return out end
        if n > HOLDS_CAP then n = HOLDS_CAP end
        for i = 1, n do
            local ok2, v = pcall(function() return list[i] end)
            local name = ok2 and freight_name(enum_value(v)) or nil
            if name and name ~= "None" then out[#out + 1] = name end
        end
        return out
    end

    local function freight_max(freight, ftype)
        if not freight then return nil end
        local field = ftype and FREIGHT_MAX_FIELDS[ftype] or nil
        local v = field and util.read_number(freight, field) or nil
        if v and v > 0 then return v end
        v = util.read_number(freight, "maxfreight")
        if v and v > 0 then return v end
        return nil
    end

    -- XZX-46: what a car's AFreight accepts (TArray<EFreightType> LoadableFreight) and the capacity for each of
    -- those cargoes (MaxFreight<Cargo>). Read-only, once per car class, re-read every loadable_refresh_exports
    -- exports (about 10 minutes), so a train costs nothing extra per export.
    local function loadable_of(class, freight)
        if not freight or class == nil or class == "" then return nil end
        local n = state.export_n
        local C = state.load_cache[class]
        if C and C.next > n then return C end
        local list = freight_list(freight, "LoadableFreight")
        local caps = {}
        for i = 1, #list do
            local field = FREIGHT_MAX_FIELDS[list[i]]
            local v = field and util.read_number(freight, field) or nil
            if v and v > 0 then caps[#caps + 1] = { list[i], v } end
        end
        C = { list = list, caps = (#caps > 0) and util.omap(caps) or nil, next = n + (config.loadable_refresh_exports or 600) }
        state.load_cache[class] = C
        return C
    end

    local function spline_type_name(v)
        if type(v) == "number" then return SPLINE_TYPES[v] or tostring(v) end
        if type(v) == "string" and v ~= "" then return v end
        return nil
    end

    local function xyz(obj, prop)
        local x, y, z = util.prop_xyz(obj, prop)
        if x == nil then return nil end
        return util.omap({ { "x", x }, { "y", y }, { "z", z } })
    end

    local function pos_fields(obj)
        local x, y, z = util.actor_pos(obj)
        return x, y, z, util.actor_yaw(obj)
    end

    local function note_match(kind, name, count)
        local prev = state.matched[kind]
        if prev == name then return end
        state.matched[kind] = name
        if name then
            util.log(string.format("found %s via %s (%d)", kind, name, count))
        end
    end

    local function export_player(obj)
        local id = util.id_of(obj)
        if not id then return nil end
        local x, y, z, yaw = pos_fields(obj)
        local row = {
            { "id", id },
            { "name", util.read_text(obj, "PlayerName") },
            { "class", util.class_name(obj) },
            { "x", x }, { "y", y }, { "z", z },
            { "yaw", yaw },
        }
        -- XZX-28: the loco this player is driving/riding (ASCharacter.PossessedLocomotive), read-only.
        local pl = util.child(obj, "PossessedLocomotive")
        if pl then row[#row + 1] = { "loco_id", util.id_of(pl) } end
        if config.export_player_money then
            row[#row + 1] = { "money", util.read_number(obj, "PlayerMoney") }
            row[#row + 1] = { "xp", util.read_number(obj, "PlayerXp") }
        end
        return util.omap(row)
    end

    -- XZX-32: coupled-car id without the GetFullName string that util.child builds for every link on every tick.
    local function frame_link(obj, prop)
        return util.link_id(obj, prop)
    end

    -- XZX-28: read-only physics properties (no RPCs). Missing properties are left out.
    local function add_kv(row, key, value)
        if value ~= nil then row.kvs[#row.kvs + 1] = { key, value } end
    end

    local function add_optional(row, obj, S, pitch)
        add_kv(row, "pitch", pitch)
        add_kv(row, "loco_pitch_angle", util.read_number(obj, "locopitchangle"))
        if S.loco then
            add_kv(row, "te_lbf", util.read_number(obj, "tractiveeffort_lbf"))
            add_kv(row, "te_current", util.read_number(obj, "currenttractiveeffort"))
            add_kv(row, "te_spec", util.read_number(obj, "TractiveEffort"))
            add_kv(row, "drivers_force_n", util.read_number(obj, "WeightForceOnDriversNewton"))
            add_kv(row, "wheel_slip", util.read_bool_opt(obj, "bWheelSlip"))
            add_kv(row, "slippery", util.read_bool_opt(obj, "bSlipperyTrack"))
            local who = util.read_text(obj, "CurrentPlayer")
            if who ~= "" then add_kv(row, "current_player", who) end
        end
    end

    -- XZX-32: the fields of a frame that do not change while it exists (name, number, type, class, loco flag,
    -- component handles). A plain car (no regulator, boiler, tender ... and not a loco or tender) never grows
    -- components, so its statics are read once and reused for frame_static_ticks exports. Every other frame
    -- (locos, tenders) is read in full every tick, exactly as before.
    local function read_statics(obj)
        local S = {
            preview = util.read_bool(obj, "bIsPreviewModel"),
            name = util.read_text(obj, "FrameName"),
            number = util.read_text(obj, "FrameNumber"),
            type = util.read_text(obj, "FrameType"),
            class = util.class_name(obj),
            loco = util.read_bool(obj, "bIsLoco"),
            is_tender = util.read_bool(obj, "bIsTender"),
            fuel_type = util.read_enum(obj, "FrameFuelType"),
            max_speed = util.read_number(obj, "maxspeedms"),
            reg = util.child(obj, "MyRegulator"),
            rev = util.child(obj, "MyReverser"),
            brake = util.child(obj, "MyBrake"),
            whistle = util.child(obj, "Mywhistle"),
            valve = util.child(obj, "Myhandvalvecompressor"),
            gen_valve = util.child(obj, "Myhandvalvegenerator"),
            boiler = util.child(obj, "MyBoiler"),
            comp = util.child(obj, "Mycompressor"),
            tender = util.child(obj, "MyTender"),
            sander = util.child(obj, "Mysander"),
            freight = util.child(obj, "FreightChild"),
        }
        S.plain = not (S.loco or S.is_tender or S.reg or S.rev or S.whistle or S.valve or S.gen_valve
            or S.boiler or S.comp or S.tender or S.sander)
        return S
    end

    local function build_frame_row(obj, id, S)
        local x, y, z = util.actor_pos(obj)
        local yaw, pitch = util.actor_yaw_pitch(obj)
        local reg, rev, brake, whistle, valve = S.reg, S.rev, S.brake, S.whistle, S.valve
        local gen_valve, boiler, comp, tender, sander, freight = S.gen_valve, S.boiler, S.comp, S.tender, S.sander, S.freight
        local regulator = reg and util.read_number(reg, "OpenPercentage") or util.read_number(obj, "ThrottleInput")
        local reverser = nil
        if rev then
            reverser = util.read_number(rev, "ForwardValue") or util.read_number(rev, "DirectionValue")
        end
        if reverser == nil then reverser = util.read_number(obj, "ReverserInput") end
        local brake_v = brake and util.read_number(brake, "BrakeValue") or util.read_number(obj, "BrakeInput")
        local cf, cr = frame_link(obj, "CoupledCarFront"), frame_link(obj, "CoupledCarRear")
        local speed = util.read_number(obj, "VelocityMetersPerSecond")
        -- XZX-45: car positions for switch occupancy / watched routes (the values just read; no extra reads)
        local cb = state.cars_build
        if cb and x ~= nil and y ~= nil then cb[#cb + 1] = { id = id, x = x, y = y, v = speed } end
        local ftype = freight and freight_name(util.read_enum(freight, "CurrentTypeOfFreight")) or nil
        local fmax
        if S.fmax then
            local key = ftype or "-"
            fmax = S.fmax[key]
            if fmax == nil then
                fmax = freight_max(freight, ftype) or false
                S.fmax[key] = fmax
            end
            if fmax == false then fmax = nil end
        else
            fmax = freight_max(freight, ftype)
        end
        local row = util.omap({
            { "id", id },
            { "name", S.name },
            { "number", S.number },
            { "type", S.type },
            { "class", S.class },
            { "loco", S.loco },
            { "x", x }, { "y", y }, { "z", z },
            { "yaw", yaw },
            { "speed", speed },
            { "max_speed", S.max_speed },
            { "regulator", regulator },
            { "reverser", reverser },
            { "brake", brake_v },
            { "whistle", whistle and util.read_number(whistle, "WhistleOpenFactor") or nil },
            { "handvalve", valve and util.read_number(valve, "OpenPercentage") or nil },
            { "generator_valve", gen_valve and util.read_number(gen_valve, "OpenPercentage") or nil },
            { "boiler", boiler and util.omap({
                { "pressure", util.read_number(boiler, "CurrentBoilerPressure") },
                { "water", util.read_number(boiler, "CurrentWaterAmount") },
                { "fuel", util.read_number(boiler, "CurrentFuel") },
                { "fire", util.read_number(boiler, "CurrentFireTemperature") },
                { "water_max", util.read_number(boiler, "MaxWaterAmount") },
                { "fuel_max", util.read_number(boiler, "MaxFuel") },
                { "pressure_max", util.read_number(boiler, "MaxBoilerPressure") },
            }) or nil },
            { "compressor", comp and util.omap({
                { "pressure", util.read_number(comp, "CurrentAirPressure") },
            }) or nil },
            { "freight_type", ftype },
            { "freight_amount", freight and util.read_number(freight, "CurrentFreight") or nil },
            { "freight_max", fmax },
            -- Live mass from the dumped AFramecar / AFreight headers (units are kilograms).
            -- VehicleTotalMassKg is the current physics total; CurrentFreightMass is the cargo only.
            { "mass_kg", util.read_number(obj, "VehicleTotalMassKg") },
            { "freight_mass_kg", freight and util.read_number(freight, "CurrentFreightMass") or nil },
            { "is_tender", S.is_tender },
            { "fuel_type", S.fuel_type },
            { "sand", sander and util.omap({
                { "amount", util.read_number(sander, "SandAmount") },
                { "max", util.read_number(sander, "MaxSandAmount") },
            }) or nil },
            { "tender", tender and util.omap({
                { "fuel", util.read_number(tender, "CurrentFuelAmount") },
                { "fuel_max", util.read_number(tender, "MaxFuelAmount") },
                { "water", util.read_number(tender, "CurrentWaterAmount") },
                { "water_max", util.read_number(tender, "MaxWaterAmount") },
            }) or nil },
            { "coupled_front", cf },
            { "coupled_rear", cr },
        })
        -- XZX-46: cargoes this car accepts (per class cache; omitted when the game gives none)
        if freight then
            local C = loadable_of(S.class, freight)
            if C and #C.list > 0 then
                add_kv(row, "loadable", C.list)
                if C.caps then add_kv(row, "caps", C.caps) end
            end
        end
        -- XZX-37: the coupler graph for MU sync (only cars with a coupled neighbour; no extra reads)
        local links = state.links_build
        if links and (cf or cr) then
            links[id] = { f = cf, r = cr, loco = (S.loco and (reg ~= nil or rev ~= nil)) and true or false, obj = obj,
                reg = reg, rev = rev, brake = brake }
        end
        add_optional(row, obj, S, pitch)
        return row
    end

    local function export_frame(obj)
        local id = util.id_of(obj)
        if not id then return nil end
        local n = state.export_n
        local ttl = config.frame_static_ticks or 8
        local E = state.frame_cache[id]
        local S
        if E and E.next > n and ttl > 1 then
            S = E.S
        else
            S = read_statics(obj)
            if S.plain and not S.preview and ttl > 1 then
                state.frame_stagger = (state.frame_stagger + 1) % ttl
                S.fmax = {}
                E = E or {}
                E.S = S
                E.next = n + ttl + state.frame_stagger
                state.frame_cache[id] = E
            else
                E = nil
                state.frame_cache[id] = nil
            end
        end
        if E then E.seen = n end
        if S.preview then return nil end
        return build_frame_row(obj, id, S)
    end

    local function is_switch(obj)
        if util.read_bool(obj, "bIsSwitch") then return true end
        local kind = spline_type_name(util.read_enum(obj, "splineTrackType"))
        if kind == "Switch" then return true end
        return util.class_name(obj):lower():find("switch", 1, true) ~= nil
    end

    local function export_switch(obj)
        local id = util.id_of(obj)
        if not id then return nil end
        local x, y, z = pos_fields(obj)
        return util.omap({
            { "id", id },
            { "spline_id", id },
            { "class", util.class_name(obj) },
            { "x", x }, { "y", y }, { "z", z },
            { "state", util.read_number(obj, "SwitchState") },
            { "max_state", util.read_number(obj, "MaxSwitchState") },
        })
    end

    -- XZX-46: crane yaw, whether it is working and its load capacity, read-only. The ray offset and the max
    -- capacity are fixed per crane and read once (cleared on a new load).
    local function export_crane(obj)
        local id = util.id_of(obj)
        if not id then return nil end
        local x, y, z, yaw = pos_fields(obj)
        local C = state.crane_cache[id]
        if not C then
            C = { ray = util.read_number(obj, "RayCastOffsetForward"), capmax = util.read_number(obj, "CraneLoadCapacityMax") }
            state.crane_cache[id] = C
        end
        return util.omap({
            { "id", id },
            { "class", util.class_name(obj) },
            { "freight_type", freight_name(util.read_enum(obj, "TypeOfFreight")) },
            { "x", x }, { "y", y }, { "z", z },
            { "yaw", yaw },
            { "working", util.read_bool_opt(obj, "bIsWorking") },
            { "load_cap", util.read_number(obj, "CraneLoadCapacity") },
            { "load_cap_max", C.capmax },
            { "ray_fwd_cm", C.ray },
        })
    end

    -- XZX-49: a chute, read-only. Fixed facts (class, cargo, whether it can be aimed, its storage, the spout
    -- component) are read once per chute; position, the spout's world position and bIsCurrentlyLoading are read
    -- with the rest of the industry group (every industry_interval_seconds).
    local function index_of_xyz(o, k) return o[k] end
    local function comp_pos(comp)
        if not comp then return nil end
        if not util.alive(comp) then return nil end   -- XZX-65: no UFunction on a destroyed component
        local ok, loc = pcall(function() return comp:K2_GetComponentLocation() end)
        if not ok or loc == nil then return nil end
        local okx, x = pcall(index_of_xyz, loc, "X")
        local oky, y = pcall(index_of_xyz, loc, "Y")
        local okz, z = pcall(index_of_xyz, loc, "Z")
        if not (okx and type(x) == "number" and oky and type(y) == "number") then return nil end
        return x, y, (okz and type(z) == "number") and z or 0
    end
    local function export_chute(obj, storage_id)
        local id = util.id_of(obj)
        if not id then return nil end
        local C = state.chute_cache[id]
        if not C then
            C = {
                cls = util.class_name(obj),
                ftype = freight_name(util.read_enum(obj, "TypeOfFreight")),
                yaw_on = util.read_bool_opt(obj, "bEnableYaw"),
                pitch_on = util.read_bool_opt(obj, "bEnablePitch"),
                storage = util.link_id(obj, "FreightStorageParent"),
                endc = util.child(obj, "EndLocationMeshComp"),
            }
            state.chute_cache[id] = C
        end
        local x, y, z, yaw = pos_fields(obj)
        local sx, sy, sz = nil, nil, nil
        if C.endc then
            if util.alive(C.endc) then sx, sy, sz = comp_pos(C.endc) else C.endc = nil end
        end
        return util.omap({
            { "id", id },
            { "kind", "chute" },
            { "class", C.cls },
            { "freight_type", C.ftype },
            { "x", x }, { "y", y }, { "z", z },
            { "yaw", yaw },
            { "spout_x", sx }, { "spout_y", sy }, { "spout_z", sz },
            { "loading", util.read_bool_opt(obj, "bIsCurrentlyLoading") },
            { "aim_yaw", C.yaw_on },
            { "aim_pitch", C.pitch_on },
            { "storage_id", C.storage or storage_id },
        })
    end
    local function collect_chutes(obj, list, seen, storage_id)
        for _, slot in ipairs(CHUTE_SLOTS) do
            local chute = util.child(obj, slot)
            if chute then
                local cid = util.id_of(chute)
                if cid and not seen[cid] then
                    seen[cid] = true
                    local ok, row = pcall(export_chute, chute, storage_id)
                    if ok and row then list[#list + 1] = row end
                end
            end
        end
    end

    local function export_storage(role, obj, seen_cranes)
        local id = util.id_of(obj)
        if not id then return nil end
        local cranes = util.arr({})
        for _, slot in ipairs(CRANE_SLOTS) do
            local crane = util.child(obj, slot)
            if crane then
                local cid = util.id_of(crane)
                if cid then seen_cranes[cid] = true end
                local row = export_crane(crane)
                if row then cranes[#cranes + 1] = row end
            end
        end
        -- storagetype is an FString the game leaves empty; HoldableFreightTypes says what the storage takes.
        local holds = freight_list(obj, "HoldableFreightTypes")
        local stype = util.read_text(obj, "storagetype")
        if stype == "" and #holds > 0 then stype = holds[1] end
        local row = util.omap({
            { "role", role },
            { "id", id },
            { "type", stype },
            { "holds", holds },
            { "amount", util.read_number(obj, "CurrentItemsNum") },
            { "max", util.read_number(obj, "MaxItemsNum") },
            { "unlimited", util.read_bool(obj, "bUnlimitedStorage") },
            { "cranes", cranes },
        })
        -- XZX-64: an educt (input) storage is where cars unload. Its actor position (and its FreightReceiver's, when
        -- it has one) is exported so the map can draw and spot the unload point. Keys are left out when unreadable.
        if role == "educt" then
            local okp, sx, sy, sz, syaw = pcall(pos_fields, obj)
            if okp and type(sx) == "number" and type(sy) == "number" then
                row.kvs[#row.kvs + 1] = { "x", sx }
                row.kvs[#row.kvs + 1] = { "y", sy }
                row.kvs[#row.kvs + 1] = { "z", sz }
                row.kvs[#row.kvs + 1] = { "yaw", syaw }
            end
            local recv = util.child(obj, "FreightReceiver")
            if recv then
                local okr, rx, ry, rz = pcall(util.actor_pos, recv)
                if okr and type(rx) == "number" and type(ry) == "number" then
                    row.kvs[#row.kvs + 1] = { "rx", rx }
                    row.kvs[#row.kvs + 1] = { "ry", ry }
                    row.kvs[#row.kvs + 1] = { "rz", rz }
                end
            end
        end
        -- XZX-49: chutes only on product storages (an educt chute would unload, which spotting does not do);
        -- the key is left out when there are none so crane-only worlds export exactly as before.
        if role == "product" then
            local chutes = util.arr({})
            collect_chutes(obj, chutes, seen_cranes, id)
            if #chutes > 0 then row.kvs[#row.kvs + 1] = { "chutes", chutes } end
        end
        return row
    end

    local function export_industry(obj, seen_cranes)
        if util.read_bool(obj, "bIsPlacementPreview") then return nil end
        local id = util.id_of(obj)
        if not id then return nil end
        local x, y, z = pos_fields(obj)
        local storages = util.arr({})
        local cranes = util.arr({})
        for _, slot in ipairs(STORAGE_SLOTS) do
            local storage = util.child(obj, slot[2])
            if storage then
                local row = export_storage(slot[1], storage, seen_cranes)
                if row then storages[#storages + 1] = row end
            end
        end
        local chutes = util.arr({})
        for i = 1, #storages do
            local kvs = storages[i].kvs
            for k = 1, #kvs do
                if kvs[k][1] == "cranes" then
                    local list = kvs[k][2]
                    for c = 1, #list do
                        cranes[#cranes + 1] = list[c]
                    end
                elseif kvs[k][1] == "chutes" then
                    local list = kvs[k][2]
                    for c = 1, #list do
                        chutes[#chutes + 1] = list[c]
                    end
                end
            end
        end
        collect_chutes(obj, chutes, seen_cranes, nil)   -- XZX-49: chutes on the industry itself (FreightStorageParent names the storage)
        local row = util.omap({
            { "id", id },
            { "type", util.class_name(obj) },
            { "name", util.read_text(obj, "IndustryName") },
            { "x", x }, { "y", y }, { "z", z },
            { "storages", storages },
            { "cranes", cranes },
        })
        if #chutes > 0 then row.kvs[#row.kvs + 1] = { "chutes", chutes } end
        return row
    end

    local function facility_kind(obj)
        local cls = util.class_name(obj):lower()
        if cls:find("sand", 1, true) then return "sand" end
        if cls:find("water", 1, true) then return "water" end
        if cls:find("coalmine", 1, true) then return nil end
        if cls:find("coal", 1, true) then return "coal" end
        if cls:find("woodrick", 1, true) or cls:find("firewood", 1, true) then return "firewood" end
        return nil
    end

    -- What a facility holds, read-only: its own AStorage (water towers, sand houses) or its product storages.
    local function store_row(st)
        local holds = freight_list(st, "HoldableFreightTypes")
        local stype = util.read_text(st, "storagetype")
        if stype == "" and #holds > 0 then stype = holds[1] end
        return util.omap({
            { "type", stype },
            { "amount", util.read_number(st, "CurrentItemsNum") },
            { "max", util.read_number(st, "MaxItemsNum") },
        })
    end

    local function facility_stores(obj)
        local out = util.arr({})
        local own = util.child(obj, "Storage")
        if own then
            out[#out + 1] = store_row(own)
            return out
        end
        for _, slot in ipairs(STORAGE_SLOTS) do
            if slot[1] == "product" then
                local st = util.child(obj, slot[2])
                if st then out[#out + 1] = store_row(st) end
            end
        end
        return out
    end

    local function export_facility(obj, kind)
        local id = util.id_of(obj)
        if not id then return nil end
        local x, y, z, yaw = pos_fields(obj)
        local ok, stores = pcall(function() return facility_stores(obj) end)
        if not ok then stores = util.arr({}) end
        return util.omap({
            { "id", id },
            { "kind", kind },
            { "class", util.class_name(obj) },
            { "name", util.read_text(obj, "IndustryName") },
            { "x", x }, { "y", y }, { "z", z },
            { "yaw", yaw },
            { "stores", stores },
        })
    end

    local function export_turntable(obj)
        local id = util.id_of(obj)
        if not id then return nil end
        local x, y, z, yaw = pos_fields(obj)
        local child = util.child(obj, "ChildSplineTrack")
        return util.omap({
            { "id", id },
            { "class", util.class_name(obj) },
            { "x", x }, { "y", y }, { "z", z },
            { "yaw", yaw },
            { "relative_yaw", util.read_number(obj, "TurntableRelativeYaw") },
            { "spline_id", child and util.id_of(child) or nil },
        })
    end

    local function link_id(obj, prop)
        return util.link_id(obj, prop)
    end

    local function export_track(obj)
        local id = util.id_of(obj)
        if not id then return nil end
        local x, y, z = pos_fields(obj)
        local points = util.arr({})
        local start_pt = xyz(obj, "StartLocation")
        local end_pt = xyz(obj, "endlocation")
        if start_pt then points[#points + 1] = start_pt end
        if end_pt then points[#points + 1] = end_pt end
        if #points == 0 and x ~= nil then
            points[1] = util.omap({ { "x", x }, { "y", y }, { "z", z } })
        end
        local sw = is_switch(obj)
        local row = util.omap({
            { "id", id },
            { "type", spline_type_name(util.read_enum(obj, "splineTrackType")) },
            { "class", util.class_name(obj) },
            { "switch", sw },
            { "state", util.read_number(obj, "SwitchState") },
            { "max_state", util.read_number(obj, "MaxSwitchState") },
            { "x", x }, { "y", y }, { "z", z },
            { "start", start_pt },
            { "end", end_pt },
            { "start_tangent", xyz(obj, "StartTangent") },
            { "end_tangent", xyz(obj, "EndTangent") },
            { "points", points },
            { "connections", util.omap({
                { "start1", link_id(obj, "StartSpline1") },
                { "end1", link_id(obj, "EndSpline1") },
                { "end2", link_id(obj, "EndSpline2") },
                { "end3", link_id(obj, "EndSpline3") },
            }) },
        })
        return row, sw
    end

    local autofire_on = false   -- XZX-47: autofire.lua loaded (main.lua set_autofire)
    local curve_on = false      -- XZX-48: curve.lua loaded (main.lua set_curve)
    local function features()
        return util.omap({
            { "switches", true },
            { "engines", true },
            { "cranes", false },
            { "chutes", false },
            { "teleport", true },
            { "save", true },
            { "rename", true },
            { "car_brake", true },
            { "valves", true },
            { "cargo", true },
            { "teleport_car", config.allow_teleport_car and true or false },
            { "rescue_car", config.allow_rescue_car == true },
            { "uncouple", config.allow_uncouple ~= false },
            { "autopilot", config.allow_autopilot ~= false },
            { "mu_sync", config.allow_mu_sync ~= false },
            { "dispatch", config.allow_autopilot ~= false and config.autopilot_dispatch ~= false },   -- XZX-45
            { "loaders", true },   -- XZX-46: cars carry loadable / caps, cranes carry yaw / working / load_cap
            { "fill_water", config.allow_fill_water ~= false },   -- XZX-47
            { "autofire", autofire_on and config.autofire ~= false or false },   -- XZX-47
            { "curve", config.allow_autopilot ~= false and curve_on or false },   -- XZX-48: curve slowdown (curve.lua)
        })
    end

    local function ipc_block()
        local seen, done, ev = 0, 0, 0
        if ipc.ids then
            seen, done, ev = ipc.ids()
        end
        return util.omap({
            { "proto", 2 },
            { "boot_id", state.boot_id },
            { "last_seen_id", seen or 0 },
            { "last_done_id", done or 0 },
            { "event_seq", ev or 0 },
        })
    end

    -- XZX-36: status of the cruise control / auto-stop (set by main.lua through set_autopilot)
    local autopilot_mod = nil
    local function autopilot_block()
        if autopilot_mod then
            local ok, v = pcall(autopilot_mod.status_omap)
            if ok and v then return v end
        end
        return util.omap({ { "active", false } })
    end
    -- XZX-39: every train on autopilot (plus recent ends, with their reasons), one entry per lead loco
    local function autopilots_block()
        if autopilot_mod and autopilot_mod.list_omap then
            local ok, v = pcall(autopilot_mod.list_omap)
            if ok and v then return v end
        end
        return util.arr({})
    end

    -- XZX-37: multi-loco trains and their MU sync state (set by main.lua through set_mu)
    local mu_mod = nil
    local function mu_block()
        if mu_mod then
            local ok, v = pcall(mu_mod.status_omap)
            if ok and v then return v end
        end
        return util.omap({ { "allowed", false }, { "consists", util.arr({}) } })
    end

    local function shell(gm, in_menu, grace, world)
        state.seq = state.seq + 1
        return util.omap({
            { "proto", 2 },
            { "boot_id", state.boot_id },
            { "seq", state.seq },
            { "t", os.time() },
            { "in_menu", in_menu },
            { "grace", grace },
            { "world", world or "" },
            { "level", level_of(world or "") },
            { "host", gm and looks_like_host(gm) or false },
            { "features", features() },
            { "players", util.arr({}) },
            { "frames", util.arr({}) },
            { "switches", util.arr({}) },
            { "industries", util.arr({}) },
            { "facilities", util.arr({}) },
            { "turntables", util.arr({}) },
            { "ipc", ipc_block() },
            { "autopilot", autopilot_block() },
            { "autopilots", autopilots_block() },
            { "mu", mu_block() },
        })
    end

    local function write_named(filename, root)
        local ok, err = ipc.write_snapshot(filename, root)
        if not ok then
            util.log("write " .. filename .. " failed: " .. tostring(err))
        end
        return ok
    end

    local function write_tracks(world, tracks, truncated)
        state.track_seq = state.track_seq + 1
        local root = util.omap({
            { "proto", 2 },
            { "boot_id", state.boot_id },
            { "seq", state.track_seq },
            { "t", os.time() },
            { "world", world or "" },
            { "level", level_of(world or "") },
            { "truncated", truncated and true or false },
            { "tracks", tracks },
        })
        if write_named("world_tracks.json", root) and #tracks ~= state.last_track_count then
            state.last_track_count = #tracks
            util.log(string.format("tracks seq=%d count=%d", state.track_seq, #tracks))
        end
    end

    local function empty_tracks(world)
        write_tracks(world, util.arr({}), false)
    end

    local function set_mode(mode, world)
        if state.snapshot_mode == mode then return end
        state.snapshot_mode = mode
        if mode ~= "live" then
            empty_tracks(world)
        end
    end

    local M = {}

    -- XZX-32: everything the live export remembers between ticks. Cleared on a new load / world.
    local function reset_caches()
        state.frame_cache = {}
        state.load_cache = {}
        state.crane_cache = {}
        state.chute_cache = {}
        state.frames_list, state.frames_cls, state.frames_next = nil, nil, 0
        state.gm, state.gm_n = nil, 0
        state.group, state.group_at = nil, 0
        state.switch_objs = nil
        state.track_job = nil
        state.last_track_at = 0
        if mu_mod then pcall(mu_mod.reset) end
    end

    local function mark_new_load(reason)
        state.load_token = state.load_token + 1
        state.world_loaded_at = os.time()
        reset_caches()
        util.log("new load #" .. tostring(state.load_token) .. " (" .. reason .. ") -> grace period restarted")
    end

    function M.on_load_map()
        state.last_gm_addr = nil
        state.last_gm_name = ""
        state.snapshot_mode = ""
        mark_new_load("LoadMap")
    end

    -- Commands that change a car's static fields (rename, rescue / respawn) call this so the next export re-reads
    -- the cars instead of waiting for frame_static_ticks, and re-finds the car list.
    function M.invalidate_frames()
        state.frame_cache = {}
        state.frames_next = 0
    end

    -- Game mode: FindAllOf once, then reuse while the object is alive (re-found every 30 exports as a safety net).
    local function cached_game_mode()
        local gm = state.gm
        if gm and state.gm_n < 30 and util.alive(gm) then
            state.gm_n = state.gm_n + 1
            return gm
        end
        gm = find_game_mode()
        state.gm = gm
        state.gm_n = 0
        return gm
    end

    -- Section timing (os.clock, ms), summed between verbose log lines.
    local perf = { n = 0, sum = {}, max = {} }
    local function perf_add(key, ms)
        perf.sum[key] = (perf.sum[key] or 0) + ms
        if ms > (perf.max[key] or 0) then perf.max[key] = ms end
    end
    local PERF_KEYS = { "find", "frames", "players", "switches", "group", "tracks", "write", "total" }
    local function perf_line()
        local parts = {}
        local n = math.max(1, perf.n)
        for _, k in ipairs(PERF_KEYS) do
            parts[#parts + 1] = string.format("%s %.0f/%.0f", k, (perf.sum[k] or 0) / n, perf.max[k] or 0)
        end
        local line = string.format("perf avg/max ms over %d exports: %s", perf.n, table.concat(parts, ", "))
        perf.n, perf.sum, perf.max = 0, {}, {}
        return line
    end

    local function alive_only(list)
        local out = {}
        for i = 1, #list do
            if util.alive(list[i]) then out[#out + 1] = list[i] end
        end
        return out
    end

    -- Industries, facilities, turntables and players barely change: re-read them every industry_interval_seconds
    -- and send the same rows in between.
    local function refresh_group()
        local players, player_cls = util.find_first(PLAYER_CLASSES)
        local industries, industry_cls = util.find_first(INDUSTRY_CLASSES)
        local turntables, turn_cls = util.find_first(TURNTABLE_CLASSES)
        local cranes = util.find_first(CRANE_CLASSES)
        local waters = util.find_first(WATER_CLASSES)
        local sands = util.find_first(SAND_CLASSES)

        note_match("players", player_cls, #players)
        note_match("industries", industry_cls, #industries)
        note_match("turntables", turn_cls, #turntables)

        local seen_cranes = {}
        local industry_rows = util.each(industries, function(obj)
            return export_industry(obj, seen_cranes)
        end, config.max_actors)

        local facilities = util.arr({})
        local seen_facilities = {}
        local function push_facility(row)
            if not row then return end
            local id = nil
            for i = 1, #row.kvs do
                if row.kvs[i][1] == "id" then id = row.kvs[i][2] end
            end
            if id and seen_facilities[id] then return end
            if id then seen_facilities[id] = true end
            facilities[#facilities + 1] = row
        end
        local function add_facilities(list, forced_kind, skip_industry)
            for i = 1, math.min(#list, config.max_actors) do
                local obj = list[i]
                local kind = forced_kind or facility_kind(obj)
                local cls = util.class_name(obj):lower()
                if kind and not (skip_industry and cls:find("industry", 1, true)) then
                    local ok, row = pcall(export_facility, obj, kind)
                    if ok then push_facility(row) end
                end
            end
        end
        add_facilities(industries, nil, false)
        add_facilities(waters, "water", true)
        add_facilities(sands, "sand", true)
        for i = 1, #cranes do
            local obj = cranes[i]
            local id = util.id_of(obj)
            if id and not seen_cranes[id] then
                local x, y, z = util.actor_pos(obj)
                push_facility(util.omap({
                    { "id", id },
                    { "kind", "crane" },
                    { "class", util.class_name(obj) },
                    { "name", "" },
                    { "x", x }, { "y", y }, { "z", z },
                    { "yaw", nil },
                }))
            end
        end

        local turn_rows = util.each(turntables, export_turntable, config.max_actors)
        return { players = players, industries = industry_rows, facilities = facilities, turntables = turn_rows }
    end

    -- Chunked track pass: a full pass over every SplineTrack is the most expensive thing the export does, so it
    -- runs track_chunk tracks per export (the first pass after a load runs all at once so switches show up
    -- immediately) and writes world_tracks.json when the pass completes. The switches found by the pass are
    -- remembered, so per-export switch rows no longer scan every track.
    local function step_tracks(world, now)
        local job = state.track_job
        if not job then
            if state.track_seq ~= 0 and state.switch_objs ~= nil
                and (now - (state.last_track_at or 0)) < config.track_interval_seconds then
                return
            end
            local tracks, track_cls = util.find_first(TRACK_CLASSES)
            note_match("tracks", track_cls, #tracks)
            job = {
                list = tracks, i = 1, cap = math.min(#tracks, config.max_tracks),
                rows = util.arr({}), sw = {}, world = world,
                all_at_once = state.switch_objs == nil,
            }
            state.track_job = job
        end
        local stop = job.cap
        if not job.all_at_once then
            stop = math.min(job.cap, job.i + (config.track_chunk or 300) - 1)
        end
        for i = job.i, stop do
            local obj = job.list[i]
            -- XZX-65: the pass list is kept across exports (track_chunk per export), so a track deleted by the
            -- player meanwhile is still in it. Skip it before any read: K2_GetActorLocation on a destroyed
            -- actor is a native UE4SS ProcessEvent crash that pcall cannot catch.
            local ok, row, sw = false, nil, nil
            if util.alive(obj) then
                ok, row, sw = pcall(export_track, obj)
            end
            if ok and row ~= nil then
                job.rows[#job.rows + 1] = row
                if sw then job.sw[#job.sw + 1] = obj end
            end
        end
        job.i = stop + 1
        if job.i > job.cap then
            state.track_job = nil
            state.switch_objs = job.sw
            write_tracks(job.world, job.rows, #job.list > config.max_tracks)
            state.last_track_at = now
            if #job.list > config.max_tracks and not state.capped.tracks then
                state.capped.tracks = true
                util.log("track export capped at " .. tostring(config.max_tracks))
            end
        end
    end

    function M.last_ms()
        return state.last_ms, state.ema_ms
    end

    function M.tick(now)
        now = now or os.time()
        local T0 = os.clock()
        local gm = cached_game_mode()
        if not gm then
            set_mode("menu", "")
            write_named("world.json", shell(nil, true, false, ""))
            return
        end

        local addr = nil
        pcall(function() addr = gm:GetAddress() end)
        local gm_name = util.safe_name(gm)
        if addr ~= state.last_gm_addr or gm_name ~= state.last_gm_name then
            local new_world = gm_name ~= state.last_gm_name
            state.last_gm_addr = addr
            state.last_gm_name = gm_name
            if new_world then
                mark_new_load("game mode " .. gm_name)
                state.gm = gm   -- mark_new_load cleared the caches; keep the game mode we just found
            end
        end

        local world = world_of(gm)
        if is_menu_name(world) then
            set_mode("menu", world)
            write_named("world.json", shell(gm, true, false, world))
            return
        end

        local waited = now - state.world_loaded_at
        if waited < config.grace_seconds then
            set_mode("grace", world)
            write_named("world.json", shell(gm, false, true, world))
            return
        end

        set_mode("live", world)
        state.export_n = state.export_n + 1
        local n = state.export_n
        local group_s = config.industry_interval_seconds or 3

        -- car list: FindAllOf every frame_list_refresh_ticks exports, the cached list (alive only) in between
        local t = os.clock()
        local frames
        if state.frames_list == nil or n >= state.frames_next then
            frames, state.frames_cls = util.find_first(FRAME_CLASSES)
            state.frames_list = frames
            state.frames_next = n + (config.frame_list_refresh_ticks or 3)
            note_match("frames", state.frames_cls, #frames)
        else
            frames = alive_only(state.frames_list)
            state.frames_list = frames
        end
        local group_fresh = false
        if state.group == nil or (now - state.group_at) >= group_s then
            group_fresh = true
        end
        perf_add("find", (os.clock() - t) * 1000)

        t = os.clock()
        state.links_build = mu_mod and {} or nil
        -- XZX-45: only while a train has a route on autopilot (or a watched route)
        local want_cars = false
        if autopilot_mod and autopilot_mod.wants_cars then
            local okw, w = pcall(autopilot_mod.wants_cars)
            want_cars = okw and w == true
        end
        state.cars_build = want_cars and {} or nil
        local frame_rows, frame_full = util.each(frames, export_frame, config.max_actors)
        if state.cars_build then
            local ok_c, err_c = pcall(autopilot_mod.on_cars, state.cars_build)
            if not ok_c then util.log("dispatch cars error: " .. tostring(err_c)) end
        end
        state.cars_build = nil
        if mu_mod and state.links_build then
            -- (on a client the levers are the host's: MU sync runs on the host only, like engine_control)
            local ok_mu, err_mu = pcall(mu_mod.on_graph, looks_like_host(gm) and state.links_build or {})
            if not ok_mu then util.log("MU graph error: " .. tostring(err_mu)) end
        end
        state.links_build = nil
        local cache = state.frame_cache
        for id, E in pairs(cache) do
            if E.seen ~= n then cache[id] = nil end
        end
        perf_add("frames", (os.clock() - t) * 1000)

        t = os.clock()
        if group_fresh then
            state.group = refresh_group()
            state.group_at = now
        end
        local G = state.group
        perf_add("group", (os.clock() - t) * 1000)

        t = os.clock()
        local player_rows = util.each(alive_only(G.players), export_player, config.max_actors)
        -- XZX-60: with several players, mark the local (host) conductor so the map can use its height.
        if #player_rows > 1 then
            local alive = alive_only(G.players)
            local function yes(obj, m)
                local ok, v = pcall(function() return obj[m](obj) end)
                return ok and v == true
            end
            local idx = nil
            for i = 1, math.min(#alive, #player_rows) do
                if yes(alive[i], "IsLocallyControlled") then idx = i; break end
            end
            if not idx then
                for i = 1, math.min(#alive, #player_rows) do
                    local pc = util.child(alive[i], "PlayerController")
                    if pc and yes(pc, "IsLocalPlayerController") then idx = i; break end
                end
            end
            -- match by id: a player whose row could not be built is left out of player_rows
            local lid = idx and util.id_of(alive[idx]) or nil
            if lid then
                for j = 1, #player_rows do
                    local row = player_rows[j]
                    if type(row) == "table" and row.kvs then
                        for q = 1, #row.kvs do
                            if row.kvs[q][1] == "id" and row.kvs[q][2] == lid then
                                row.kvs[#row.kvs + 1] = { "local", true }
                            end
                        end
                    end
                end
            end
        end
        perf_add("players", (os.clock() - t) * 1000)

        t = os.clock()
        local switches = util.arr({})
        if state.switch_objs == nil then
            step_tracks(world, now)   -- first pass after a load: all tracks at once so the switches are in this export
        end
        local sw_objs = state.switch_objs
        if sw_objs then
            for i = 1, #sw_objs do
                if util.alive(sw_objs[i]) then
                    local ok, row = pcall(export_switch, sw_objs[i])
                    if ok and row then switches[#switches + 1] = row end
                end
            end
        end
        perf_add("switches", (os.clock() - t) * 1000)

        local root = shell(gm, false, false, world)
        for i = 1, #root.kvs do
            local key = root.kvs[i][1]
            if key == "players" then root.kvs[i][2] = player_rows end
            if key == "frames" then root.kvs[i][2] = frame_rows end
            if key == "switches" then root.kvs[i][2] = switches end
            if key == "industries" then root.kvs[i][2] = G.industries end
            if key == "facilities" then root.kvs[i][2] = G.facilities end
            if key == "turntables" then root.kvs[i][2] = G.turntables end
        end
        -- XZX-45: shared-track reservations and per-switch lining status (only while some route needs them)
        if want_cars and autopilot_mod.dispatch_omap then
            local ok_d, d = pcall(autopilot_mod.dispatch_omap)
            if ok_d and d then root.kvs[#root.kvs + 1] = { "dispatch", d } end
        end
        -- cost of the previous exports, so a live world.json shows what the exporter costs the game thread
        root.kvs[#root.kvs + 1] = { "perf", util.omap({
            { "export_ms", math.floor(state.last_ms * 10 + 0.5) / 10 },
            { "avg_ms", math.floor(state.ema_ms * 10 + 0.5) / 10 },
        }) }
        t = os.clock()
        write_named("world.json", root)
        perf_add("write", (os.clock() - t) * 1000)

        if frame_full > config.max_actors and not state.capped.frames then
            state.capped.frames = true
            util.log("frame export capped at " .. tostring(config.max_actors))
        end

        t = os.clock()
        step_tracks(world, now)
        perf_add("tracks", (os.clock() - t) * 1000)

        local total = (os.clock() - T0) * 1000
        perf_add("total", total)
        perf.n = perf.n + 1
        state.last_ms = total
        state.ema_ms = state.ema_ms == 0 and total or (state.ema_ms * 0.7 + total * 0.3)

        if config.verbose and (now - state.last_log_at) >= 30 then
            state.last_log_at = now
            util.log(string.format(
                "world seq=%d frames=%d players=%d switches=%d industries=%d facilities=%d",
                state.seq, #frame_rows, #player_rows, #switches, #G.industries, #G.facilities
            ))
            util.log(perf_line())
        end
    end

    function M.set_autopilot(ap)
        autopilot_mod = ap
    end

    function M.set_autofire(af) autofire_on = af ~= nil end
    function M.set_curve(c) curve_on = c ~= nil end   -- XZX-48

    function M.set_mu(m)
        mu_mod = m
    end

    -- XZX-45: SwitchState of one switch, read live from the switch object the track pass found (one property
    -- read; no FindAllOf). nil when the switch is unknown (not found yet, or gone).
    local sw_index, sw_index_src = nil, nil
    function M.switch_state(id)
        local list = state.switch_objs
        if not list then return nil end
        if sw_index_src ~= list then
            sw_index, sw_index_src = {}, list
            for i = 1, #list do
                local sid = util.id_of(list[i])
                if sid then sw_index[sid:upper()] = list[i] end
            end
        end
        local obj = sw_index[tostring(id or ""):upper()]
        if not obj or not util.alive(obj) then return nil end
        return util.read_number(obj, "SwitchState")
    end
    function M.switch_obj(id)
        if M.switch_state(id) == nil then return nil end
        return sw_index[tostring(id or ""):upper()]
    end

    function M.boot_id()
        return state.boot_id
    end

    function M.load_token()
        return state.load_token
    end

    function M.is_live()
        return state.snapshot_mode == "live"
    end

    return M
end
