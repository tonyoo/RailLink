-- XZX-32 test harness (run through run_mock_tests.py). Builds a mock UE4SS world, runs export.tick against a
-- Scripts directory and returns the serialized snapshots plus API call counts.
-- Usage: dofile(this)(scripts_dir, scenario) -> result table
return function(scripts_dir, sc)
    local counts = { find = 0, valid = 0, fullname = 0, prop = 0, method = 0 }
    -- XZX-65: in the game, a reflected UFunction on a destroyed actor is a native crash (pcall cannot catch it).
    -- The mock records every such call here instead.
    local stale_calls = {}
    local function reset_counts() for k in pairs(counts) do counts[k] = 0 end end

    local all = {}  -- class list name -> list of objects
    local serial = 0
    local function mkobj(class, props)
        serial = serial + 1
        local o = { __dead = false, __addr = 0x1000 + serial * 16 }
        local full = class .. " /Game/Maps/Mainland.Mainland:PersistentLevel." .. class .. "_" .. serial
        local function reflected(name, fn)
            return function(...)
                if o.__dead and o.__freed then stale_calls[#stale_calls + 1] = name .. " on destroyed " .. full end
                return fn(...)
            end
        end
        local methods = {
            IsValid = function() counts.valid = counts.valid + 1; return not o.__dead end,
            GetFullName = function() counts.fullname = counts.fullname + 1; return full end,
            GetAddress = function() return o.__addr end,
            GetClass = function() return { GetFName = function() return { ToString = function() return class end } end } end,
            K2_GetActorLocation = reflected("K2_GetActorLocation", function() return { X = props.X or 0, Y = props.Y or 0, Z = props.Z or 0 } end),
            K2_GetActorRotation = reflected("K2_GetActorRotation", function() return { Yaw = props.Yaw or 0, Pitch = props.Pitch or 0, Roll = 0 } end),
        }
        return setmetatable(o, { __index = function(t, k)
            local m = methods[k]
            if m then
                counts.method = counts.method + 1
                return m
            end
            local v = props[k]
            if v ~= nil then counts.prop = counts.prop + 1 end
            return v
        end }), props
    end

    -- XZX-46: a TArray stand-in (GetArrayNum + 1-based index); each call counts as a method call
    local function mkarr(items)
        local a = {}
        for i, v in ipairs(items) do a[i] = v end
        a.GetArrayNum = function() counts.method = counts.method + 1; return #items end
        return a
    end

    local world = mkobj("World", { })
    local gm = mkobj("arrGameModeBase", {})
    local gm_world = { GetFullName = function() return "World /Game/Maps/Mainland.Mainland" end, GetNetMode = function() return 1 end }
    rawset(gm, "GetWorld", function() return gm_world end)

    local frames, players, tracks, industries = {}, {}, {}, {}
    local function add_car(i, kind)
        local props = { X = i * 1000.0, Y = 50.0, Z = 10.0, Yaw = 90.0, Pitch = 1.5,
            FrameName = "Car " .. i, FrameNumber = tostring(i), FrameType = kind, bIsLoco = false, bIsTender = false,
            VelocityMetersPerSecond = 0.0, maxspeedms = 20.0, VehicleTotalMassKg = 20000.0 + i, BrakeInput = 0.0,
            ThrottleInput = 0.0, ReverserInput = 0.0, locopitchangle = 0.0 }
        local o = mkobj("Framecar_C", props)
        if kind == "boxcar" or kind == "flatcar" then
            local fr, frp = mkobj("Freight_C", { CurrentTypeOfFreight = 5, CurrentFreight = 3.0, CurrentFreightMass = 900.0, MaxFreightCoal = 10.0, maxfreight = 12.0 })
            -- XZX-46 scenario: the freight says what it accepts (TArray<EFreightType>: Coal, IronOre)
            if sc.loaders then
                frp.LoadableFreight = mkarr({ 5, 8 })
                frp.MaxFreightIronOre = 8.0
            end
            props.FreightChild = fr
        end
        frames[#frames + 1] = o
        return o, props
    end

    local car_props = {}
    local nplain = sc.cars or 10
    local prev = nil
    for i = 1, nplain + 3 do
        local o, props
        if i == 1 then
            o, props = add_car(i, "Mogul")           -- loco
            props.bIsLoco = true
            props.MyRegulator = mkobj("Reg_C", { OpenPercentage = 0.3 })
            props.MyReverser = mkobj("Rev_C", { ForwardValue = 1.0 })
            props.MyBrake = mkobj("Brk_C", { BrakeValue = 0.1 })
            props.Mywhistle = mkobj("Wh_C", { WhistleOpenFactor = 0.0 })
            props.MyBoiler = mkobj("Boiler_C", { CurrentBoilerPressure = 150.0, CurrentWaterAmount = 80.0, CurrentFuel = 20.0, CurrentFireTemperature = 600.0, MaxWaterAmount = 100.0, MaxFuel = 50.0, MaxBoilerPressure = 200.0 })
            props.Mycompressor = mkobj("Comp_C", { CurrentAirPressure = 90.0 })
            props.Mysander = mkobj("Sand_C", { SandAmount = 3.0, MaxSandAmount = 5.0 })
            props.tractiveeffort_lbf = 12000.0; props.currenttractiveeffort = 800.0; props.TractiveEffort = 15000.0
            props.WeightForceOnDriversNewton = 90000.0; props.bWheelSlip = false; props.bSlipperyTrack = false
            props.CurrentPlayer = "Anthony"
        elseif i == 2 then
            o, props = add_car(i, "Tender"); props.bIsTender = true; props.FrameFuelType = 1
            props.MyTender = mkobj("Tnd_C", { CurrentFuelAmount = 10.0, MaxFuelAmount = 20.0, CurrentWaterAmount = 5.0, MaxWaterAmount = 30.0 })
        else
            local kinds = { "boxcar", "flatcar", "caboose" }
            o, props = add_car(i, kinds[(i % 3) + 1])
        end
        car_props[i] = props
        if prev then
            car_props[i].CoupledCarFront = prev
            car_props[i - 1].CoupledCarRear = o
        end
        prev = o
    end
    -- a preview model must never be exported
    local po, pp = add_car(9999, "boxcar"); pp.bIsPreviewModel = true; car_props[9999] = pp

    local pl, pp2 = mkobj("SCharacter_C", { X = 1.0, Y = 2.0, Z = 3.0, Yaw = 10.0, PlayerName = "Anthony" })
    pp2.PossessedLocomotive = frames[1]
    players[1] = pl

    local ntracks = sc.tracks or 400
    local track_props = {}
    for i = 1, ntracks do
        local sw = (i % 14 == 0)
        local o, tp = mkobj("SplineTrack_C", { X = i * 100.0, Y = 0.0, Z = 0.0, Yaw = 0.0, splineTrackType = sw and 5 or 6, bIsSwitch = sw,
            SwitchState = sw and 0 or nil, MaxSwitchState = sw and 1 or nil,
            StartLocation = { X = i * 100.0, Y = 0.0, Z = 0.0 }, endlocation = { X = i * 100.0 + 90, Y = 0.0, Z = 0.0 },
            StartTangent = { X = 1.0, Y = 0.0, Z = 0.0 }, EndTangent = { X = 1.0, Y = 0.0, Z = 0.0 } })
        tracks[i] = o
        if i > 1 then
            tp.StartSpline1 = tracks[i - 1]
            track_props[i - 1].EndSpline1 = o
        end
        track_props[i] = tp
    end
    industries[1] = mkobj("Industry_C", { X = 5.0, Y = 6.0, Z = 7.0, Yaw = 0.0, IndustryName = "Sawmill" })
    if sc.loaders then
        -- XZX-46: a product storage (logs) with two cranes
        local ip = nil
        local crane1 = mkobj("BP_crane_log_C", { X = 100.0, Y = 450.0, Z = 0.0, Yaw = 30.0, TypeOfFreight = 2, RayCastOffsetForward = 250.0,
            CraneLoadCapacityMax = 6, CraneLoadCapacity = 6, bIsWorking = false })
        local crane2 = mkobj("BP_crane_log_C", { X = 840.0, Y = 450.0, Z = 0.0, Yaw = 30.0, TypeOfFreight = 2, RayCastOffsetForward = 250.0,
            CraneLoadCapacityMax = 6, CraneLoadCapacity = 4, bIsWorking = true })
        local st = mkobj("BP_storage_product_logs_C", { HoldableFreightTypes = mkarr({ 2 }), CurrentItemsNum = 40.0, MaxItemsNum = 100.0,
            bUnlimitedStorage = false, Mycrane1 = crane1, Mycrane2 = crane2 })
        industries[1] = mkobj("Industry_C", { X = 5.0, Y = 6.0, Z = 7.0, Yaw = 0.0, IndustryName = "Sawmill", mystorageproducts1 = st })
    end

    if sc.chutes then
        -- XZX-49: a coal mine: product storage (Coal) with a fixed chute on the storage, and an aimable chute on
        -- the industry (FreightStorageParent = that storage). The spout is a component with a world location.
        local function spout(x, y, z)
            local c = mkobj("StaticMeshComponent", {})
            rawset(c, "K2_GetComponentLocation", function() counts.method = counts.method + 1; return { X = x, Y = y, Z = z } end)
            return c
        end
        local ch1 = mkobj("BP_chute_coalmine_C", { X = 20000.0, Y = 900.0, Z = 500.0, Yaw = 90.0, TypeOfFreight = 5,
            bEnableYaw = false, bEnablePitch = false, bIsCurrentlyLoading = false, EndLocationMeshComp = spout(20000.0, 120.0, 420.0) })
        local cst = mkobj("BP_storage_product_coal_C", { HoldableFreightTypes = mkarr({ 5 }), CurrentItemsNum = 109.0, MaxItemsNum = 750.0,
            bUnlimitedStorage = false, Mychute1 = ch1 })
        local ch2 = mkobj("BP_chute_CoalTower_C", { X = 23000.0, Y = 700.0, Z = 600.0, Yaw = 0.0, TypeOfFreight = 5,
            bEnableYaw = true, bEnablePitch = true, bIsCurrentlyLoading = true, FreightStorageParent = cst,
            EndLocationMeshComp = spout(23000.0, 300.0, 450.0) })
        local est = mkobj("BP_storage_educt_beam_C", { HoldableFreightTypes = mkarr({ 11 }), CurrentItemsNum = 1.0, MaxItemsNum = 30.0,
            bUnlimitedStorage = false, Mychute1 = mkobj("BP_chute_unload_C", { X = 1.0, Y = 1.0, TypeOfFreight = 11 }) })
        industries[#industries + 1] = mkobj("BP_industry_coalmine_C", { X = 21000.0, Y = 2000.0, Z = 0.0, Yaw = 0.0, IndustryName = "Coalmine",
            mystorageproducts1 = cst, mystorageeducts1 = est, Mychute1 = ch2, Mychute2 = ch1 })
    end

    if sc.unload then
        -- XZX-64: a sawmill: educt storage (Log) with a FreightReceiver, an educt storage (Coal) without one, and a
        -- product storage. Positions: storage actor location; the receiver is a child actor with its own location.
        local recv = mkobj("BP_FreightReceiver_C", { X = 3000.0, Y = -400.0, Z = 50.0 })
        local e1 = mkobj("BP_storage_educt_logs_C", { X = 2800.0, Y = -900.0, Z = 40.0, Yaw = 90.0, HoldableFreightTypes = mkarr({ 2 }),
            CurrentItemsNum = 0.0, MaxItemsNum = 100.0, bUnlimitedStorage = false, FreightReceiver = recv })
        local e2 = mkobj("BP_storage_educt_coal_C", { X = 3600.0, Y = -900.0, Z = 40.0, Yaw = 0.0, HoldableFreightTypes = mkarr({ 5 }),
            CurrentItemsNum = 10.0, MaxItemsNum = 500.0, bUnlimitedStorage = false })
        industries[#industries + 1] = mkobj("BP_industry_sawmill_C", { X = 3200.0, Y = -1500.0, Z = 0.0, Yaw = 0.0, IndustryName = "Sawmill2",
            mystorageeducts1 = e1, mystorageeducts2 = e2 })
    end

    function FindAllOf(name)
        counts.find = counts.find + 1
        local src = ({ arrGameModeBase = { gm }, Framecar = frames, SCharacter = players, SplineTrack = tracks, Industry = industries })[name]
        if not src then return nil end
        local out = {}
        for _, o in ipairs(src) do out[#out + 1] = o end   -- destroyed objects are filtered by util.is_real
        if #out == 0 then return nil end
        return out
    end
    LoopInGameThreadWithDelay = nil

    local config = dofile(scripts_dir .. "/config.lua")
    config.grace_seconds = 0
    config.verbose = true
    for k, v in pairs(sc.config or {}) do config[k] = v end
    local util = dofile(scripts_dir .. "/util.lua")
    local logs = {}
    util.set_log(function(m) logs[#logs + 1] = m end)

    local snaps = {}
    local fake_ipc = { ids = function() return 0, 0, 0 end }
    local SKIP = { seq = true, t = true, boot_id = true, perf = true, bytes = true, complete = true, ipc = true }
    local function ser(v, top)
        if type(v) == "table" then
            if util.is_omap(v) then
                local out = {}
                for _, kv in ipairs(v.kvs) do
                    if not (top and SKIP[kv[1]]) and kv[2] ~= nil then out[#out + 1] = string.format("%q:%s", kv[1], ser(kv[2])) end
                end
                return "{" .. table.concat(out, ",") .. "}"
            end
            local out = {}
            for _, x in ipairs(v) do out[#out + 1] = ser(x) end
            return "[" .. table.concat(out, ",") .. "]"
        elseif type(v) == "number" then
            return string.format("%.14g", v)
        end
        return tostring(v)
    end
    local wrote = {}
    function fake_ipc.write_snapshot(filename, root)
        root.kvs[#root.kvs + 1] = { "bytes", 0 }
        wrote[filename] = wrote[filename] or {}
        local list = wrote[filename]
        list[#list + 1] = ser(root, true)
        list.last_perf = nil
        return true
    end

    local export = dofile(scripts_dir .. "/export.lua")(config, util, fake_ipc)
    local base = os.time() + 1000

    local res = { frames = {}, switches = {}, counts = {}, ms = {}, logs = logs, mock = {
        cars = frames, car_props = car_props, tracks = tracks, util = util, export = export, wrote = wrote,
        counts = counts, reset = reset_counts,
        add_car = function(i) local o, p = add_car(i, "boxcar"); car_props[i] = p; return o end } }
    local function mutate(tick)
        for i, p in pairs(car_props) do
            if i ~= 9999 then
                p.VelocityMetersPerSecond = i * 0.1 + tick * 0.01
                p.X = i * 1000.0 + tick * 3.0
                p.BrakeInput = (tick % 5) / 10
                if p.MyRegulator then p.MyRegulator.OpenPercentage = (tick % 10) / 10 end
                if p.FreightChild then p.FreightChild.CurrentFreight = 3.0 + tick end
            end
        end
    end
    res.mutate = mutate
    -- XZX-65: delete track i the way the game does. freed = the UObject memory is gone too (default): any later
    -- UFunction call on it is recorded in mock.stale_calls and fails like the real crash would.
    res.mock.stale_calls = stale_calls
    res.mock.delete_track = function(i, keep_listed)
        local o = tracks[i]
        rawset(o, "__dead", true)
        rawset(o, "__freed", true)
        if not keep_listed then table.remove(tracks, i) end
        return o
    end
    res.mock.tracks = tracks
    res.mock.track_props = track_props
    res.run = function(from, to)
        for tick = from, to do
            mutate(tick)
            reset_counts()
            local t0 = os.clock()
            export.tick(base + tick)
            res.ms[tick] = (os.clock() - t0) * 1000
            local c = {}
            for k, v in pairs(counts) do c[k] = v end
            c.total = c.find + c.valid + c.fullname + c.prop + c.method
            res.counts[tick] = c
            local w = wrote["world.json"]
            res.frames[tick] = w and w[#w] or ""
        end
    end
    return res
end
