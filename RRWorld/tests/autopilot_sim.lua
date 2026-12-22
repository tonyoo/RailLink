-- XZX-36 test rig: a loco + train on a polyline route with simple physics, driven by the real autopilot.lua.
-- The loco object mimics what the mod sees in game: VelocityMetersPerSecond (m/s), K2_GetActorLocation (cm),
-- MyRegulator.OpenPercentage, MyBrake.BrakeValue, MyReverser.ForwardValue, bWheelSlip, and the setters
-- (ControlsSetRegulatorValue does NOT stick, SetRegulatorValue does, like the HANDOFF notes).
return function(scripts_dir, sc)
    local G = 9.81
    local config = dofile(scripts_dir .. "config.lua")
    for k, v in pairs(sc.config or {}) do config[k] = v end
    local util = dofile(scripts_dir .. "util.lua")
    local logs = {}
    util.set_log(function(m) logs[#logs + 1] = m end)
    local acks = {}
    local ipc = { ack = function(boot, id, cmd, ok, msg) acks[#acks + 1] = { id = id, cmd = cmd, ok = ok, msg = msg } end }
    local export = { boot_id = function() return "BOOT" end }
    local ap = dofile(scripts_dir .. "autopilot.lua")(config, util, ipc, export)

    -- route: points {x, y, z} in cm, cumulative length
    local R = { pts = sc.points, cum = { 0 } }
    for i = 2, #R.pts do
        local a, b = R.pts[i - 1], R.pts[i]
        R.cum[i] = R.cum[i - 1] + math.sqrt((b[1] - a[1]) ^ 2 + (b[2] - a[2]) ^ 2)
    end
    R.total = R.cum[#R.pts]
    -- Default yaw faces the route at the start, so a northbound path is not treated as sideways.
    if sc.yaw == nil and #R.pts >= 2 then
        sc.yaw = math.deg(math.atan(R.pts[2][2] - R.pts[1][2], R.pts[2][1] - R.pts[1][1]))
    end
    local function at(s)
        s = math.max(0, math.min(R.total, s))
        local i = 1
        while i < #R.pts - 1 and R.cum[i + 1] < s do i = i + 1 end
        local L = R.cum[i + 1] - R.cum[i]
        local t = L > 0 and (s - R.cum[i]) / L or 0
        local a, b = R.pts[i], R.pts[i + 1]
        local z = a[3] + (b[3] - a[3]) * t
        local grade = L > 0 and (b[3] - a[3]) / L or 0   -- rise per run (positive = uphill in the route direction)
        return a[1] + (b[1] - a[1]) * t, a[2] + (b[2] - a[2]) * t, z, grade
    end

    local st = {
        s = sc.start_cm or 0, v = sc.v0 or 0, reg = sc.reg0 or 0, brake = sc.brake0 or 0, rev = sc.rev or 0.6,
        yaw = sc.yaw or 0, slip = false, dead = false, lateral = 0, writes = 0, t = 0,
    }
    local mass = (sc.train_kg or 200000)
    local loco_kg = sc.loco_kg or 60000
    local F_max = sc.tractive_n or 90000
    local P_max = sc.power_w or 600000
    local B_max = sc.brake_n or 120000
    local adhesion = sc.adhesion_n          -- tractive force above which the wheels slip (nil = never)

    local function part(name, fields)
        local o = fields
        o.IsValid = function() return not st.dead end
        o.GetFullName = function() return name .. " /Game/Maps/Mainland.Mainland:PersistentLevel." .. name end
        return o
    end
    local reg_part = part("Regulator_1", {})
    local brake_part = part("Brake_1", {})
    local rev_part = part("Reverser_1", {})
    local car = {}
    local props = {
        bIsLoco = true, maxspeedms = sc.maxspeed or 18,
        MyRegulator = reg_part, MyBrake = brake_part, MyReverser = rev_part,
    }
    -- XZX-44: optional boiler (sc.boiler = {pmax, p0, gen, use}): CurrentBoilerPressure / MaxBoilerPressure in psi.
    -- Steam made: gen psi/s. Steam used: use x regulator x |reverser| x (0.4 + v / 8) psi/s. Pull x p / pmax.
    local boiler = nil
    if sc.boiler then
        st.pmax = sc.boiler.pmax or 160
        st.p = sc.boiler.p0 or st.pmax
        boiler = part("Boiler_1", {})
        setmetatable(boiler, { __index = function(_, k)
            if k == "CurrentBoilerPressure" then return st.p end
            if k == "MaxBoilerPressure" then return st.pmax end
            if k == "bHasUnlimitedSteam" then return sc.boiler.unlimited == true end
        end })
        props.MyBoiler = boiler
    end
    st.rev_writes = 0
    local methods = {
        IsValid = function() return not st.dead end,
        GetFullName = function() return "BP_Loco_C /Game/Maps/Mainland.Mainland:PersistentLevel.BP_Loco_C_1" end,
        GetAddress = function() return 0xABC123 end,
        K2_GetActorRotation = function() return { Pitch = st.pitch or 0, Roll = st.roll or 0, Yaw = st.yaw or 0 } end,
        K2_GetActorLocation = function()
            local x, y, z = at(st.s)
            return { X = x, Y = y + st.lateral, Z = z }
        end,
        ControlsSetRegulatorValue = function(self, v) st.calls = (st.calls or 0) + 1 end,   -- does not stick
        SetRegulatorValue = function(self, v) st.reg = math.max(0, math.min(1, v)); st.writes = st.writes + 1 end,
        ControlsSetBrakeValue = function(self, v) st.brake = math.max(0, math.min(1, v)); st.writes = st.writes + 1 end,
        SetBrakeValue = function(self, v) st.brake = math.max(0, math.min(1, v)); st.writes = st.writes + 1 end,
        -- XZX-44: reverser setters like mu_sim (ControlsSetReverserValue does not stick); sc.rev_stuck = neither does
        ControlsSetReverserValue = function(self, v) st.rev_calls = (st.rev_calls or 0) + 1 end,
        SetReverserValue = function(self, v)
            st.rev_calls = (st.rev_calls or 0) + 1
            if sc.rev_stuck then return end
            st.rev = math.max(-1, math.min(1, v)); st.rev_writes = st.rev_writes + 1; st.writes = st.writes + 1
        end,
    }
    setmetatable(car, { __index = function(_, k)
        if methods[k] then return methods[k] end
        if k == "VelocityMetersPerSecond" then return st.v * (st.rev >= 0 and 1 or -1) end
        if k == "bWheelSlip" then return st.slip end
        if k == "ThrottleInput" then return st.reg end
        if k == "BrakeInput" then return st.brake end
        if k == "ReverserInput" then return st.rev end
        return props[k]
    end })
    setmetatable(reg_part, { __index = function(_, k) if k == "OpenPercentage" then return st.reg end end })
    setmetatable(brake_part, { __index = function(_, k) if k == "BrakeValue" then return st.brake end end })
    setmetatable(rev_part, { __index = function(_, k) if k == "ForwardValue" then return st.rev end end })

    FindAllOf = function(name)
        if name == "Framecar" then return { car } end
        return nil
    end

    local trace = {}
    -- Face relative to the route's starting heading. The loco turns with the route, so +along stays
    -- +along after a switchback; only a loco that starts facing the other way (backing) inverts this.
    local start_face = 1
    do
        local s0 = sc.start_cm or 0
        local x1, y1 = at(s0)
        local x2, y2 = at(math.min(R.total, s0 + 200))
        if math.abs(x2 - x1) + math.abs(y2 - y1) < 1 then
            x1, y1 = at(math.max(0, s0 - 200))
            x2, y2 = at(s0)
        end
        local yaw = math.rad(st.yaw or 0)
        local dot = math.cos(yaw) * (x2 - x1) + math.sin(yaw) * (y2 - y1)
        start_face = dot >= 0 and 1 or -1
    end
    local function physics(dt)
        -- +reverser moves out the loco's front; along the route that is +s when the loco faces the route
        local dir = (st.rev >= 0 and 1 or -1) * start_face
        local _, _, _, grade = at(st.s)
        -- traction: regulator share of the force limit, capped by power at speed, x reverser magnitude
        local want = st.reg * math.min(F_max, P_max / math.max(st.v, 1)) * math.min(1, math.abs(st.rev) / 0.5)
        if st.pmax then
            local b = sc.boiler
            st.p = math.max(0, math.min(st.pmax, st.p + ((b.gen or 1.5) - (b.use or 2) * st.reg * math.abs(st.rev) * (0.4 + st.v / 8)) * dt))
            want = want * st.p / st.pmax
            st.min_abs_rev = math.min(st.min_abs_rev or 9, math.abs(st.rev))
        end
        st.slip = false
        if adhesion and want > adhesion then
            st.slip = true
            want = adhesion * 0.5
        end
        local F = want
        -- air brakes build up and release with a lag (sc.brake_lag_s, first order)
        local lag = sc.brake_lag_s or 0
        if lag > 0 then st.brake_eff = (st.brake_eff or st.brake) + (st.brake - (st.brake_eff or st.brake)) * math.min(1, dt / lag)
        else st.brake_eff = st.brake end
        local brakeF = st.brake_eff * B_max
        local roll = mass * 0.002 * G
        local gradeF = -mass * G * grade * dir   -- moving dir along the route
        local a
        if st.v > 0.01 then
            a = (F - brakeF - roll + gradeF) / mass
        else
            local net = F + gradeF
            local hold = brakeF + roll
            if math.abs(net) <= hold then a = 0 else a = (net - hold * (net > 0 and 1 or -1)) / mass end
            if a < 0 then a = 0 end   -- keep the rig simple: it does not roll backwards
            if a == 0 then st.v = 0 end
        end
        st.v = math.max(0, st.v + a * dt)
        st.s = st.s + dir * st.v * dt * 100
        st.t = st.t + dt
    end

    local res = { st = st, ap = ap, acks = acks, logs = logs, trace = trace, route_total = R.total, at = at, sc = sc }
    -- run for `secs`, autopilot every tick_s; `hook(t)` may poke the rig (player moves a lever, ...)
    function res.run(secs, hook)
        local tick_s = (config.autopilot_tick_ms or 200) / 1000
        local sim_dt = 0.05
        local next_tick = 0
        local n = math.floor(secs / sim_dt + 0.5)
        for _ = 1, n do
            physics(sim_dt)
            if hook then hook(st.t) end
            if st.t >= next_tick then
                next_tick = st.t + tick_s - 1e-9
                if ap.active() then ap.tick(tick_s) end
                local s = ap.status()
                trace[#trace + 1] = { t = st.t, v = st.v, s = st.s, reg = st.reg, brake = st.brake, slip = st.slip, rev = st.rev, p = st.p, cutoff = s.cutoff, cstate = s.cutoff_state,
                    phase = s.phase, active = s.active, rem = s.remaining_cm, target = s.target_ms }
            end
        end
    end
    return res
end
