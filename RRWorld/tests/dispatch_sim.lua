-- XZX-45 test rig: several trains, each on its own 2-D path (polylines that can meet: shared track, a merge
-- switch, a diverge switch), real switch objects (SwitchState, MaxSwitchState, the conductor's
-- ServerIncreaseSplineTrackSwitchState), driven by the real autopilot.lua + dispatch.lua + commands.lua (its
-- verified switch setter) + mu.lua. Car positions go to the autopilot every second (like export.lua), so switch
-- occupancy and watched (manual) routes see where every car is.
-- sc = { trains = { { path = {{x,y},...}, cars = n, start_cm, v0, train_kg, boiler = {...}, rev }, ... },
--        switches = { { addr, state, max, fp = {x1,y1,x2,y2,...} }, ... }, config = {} }
return function(scripts_dir, sc)
    local G = 9.81
    local config = dofile(scripts_dir .. "config.lua")
    for k, v in pairs(sc.config or {}) do config[k] = v end
    local util = dofile(scripts_dir .. "util.lua")
    local logs = {}
    util.set_log(function(m) logs[#logs + 1] = m end)
    local acks = {}
    local ipc = { ack = function(boot, id, cmd, ok, msg) acks[#acks + 1] = { id = id, cmd = cmd, ok = ok, msg = msg } end }
    local switches, sw_by_id = {}, {}
    local export = { boot_id = function() return "BOOT" end }
    function export.switch_state(id)
        local s = sw_by_id[tostring(id):upper()]
        if not s or s.dead then return nil end
        if s.unreadable then return nil end
        return s.state
    end
    function export.switch_obj(id)
        local s = sw_by_id[tostring(id):upper()]
        return s and s.obj or nil
    end
    local mu = dofile(scripts_dir .. "mu.lua")(config, util)
    local dispatch = dofile(scripts_dir .. "dispatch.lua")(config, util)
    -- XZX-48: curve.lua (optional like in main.lua; sc.no_curve leaves it out)
    local curve = nil
    if not sc.no_curve then
        local okc, cmod = pcall(dofile, scripts_dir .. "curve.lua")
        if okc and cmod then curve = cmod(config) end
    end
    local ap = dofile(scripts_dir .. "autopilot.lua")(config, util, ipc, export, mu, dispatch, curve)
    mu.set_autopilot(ap)
    local commands = dofile(scripts_dir .. "commands.lua")(config, util, ipc, export, ap, mu)

    local trains, all = {}, {}
    local clock = { t = 0 }
    local function mkpath(pts)
        local P = { pts = pts, cum = { 0 } }
        for i = 2, #pts do
            P.cum[i] = P.cum[i - 1] + math.sqrt((pts[i][1] - pts[i - 1][1]) ^ 2 + (pts[i][2] - pts[i - 1][2]) ^ 2)
        end
        P.total = P.cum[#pts]
        return P
    end
    local function at(P, s)
        local pts, i = P.pts, 1
        if s <= 0 then i = 1 elseif s >= P.total then i = #pts - 1
        else while i < #pts - 1 and P.cum[i + 1] < s do i = i + 1 end end
        local L = P.cum[i + 1] - P.cum[i]
        local t = L > 0 and (s - P.cum[i]) / L or 0
        local a, b = pts[i], pts[i + 1]
        return a[1] + (b[1] - a[1]) * t, a[2] + (b[2] - a[2]) * t
    end
    local function part(st, field)
        local o = { IsValid = function() return not st.dead end,
            GetFullName = function() return "BP_Part_C /Game/Maps/M.M:PersistentLevel.P_" .. tostring(st.addr) .. field.name end }
        return setmetatable(o, { __index = function(_, k) if k == field.name then return st[field.key] end end })
    end
    local addr = 0x1000
    for k, tspec in ipairs(sc.trains) do
        local T = { k = k, s = tspec.start_cm or 0, v = tspec.v0 or 0, cars = {}, locos = {}, P = mkpath(tspec.path),
            mass = tspec.train_kg or 300000, F_max = tspec.tractive_n or 90000, P_max = tspec.power_w or 600000,
            B_max = tspec.brake_n or 160000, gap = tspec.gap or 1500 }
        local n = tspec.cars or 4
        for i = 1, n do
            addr = addr + 16
            local loco = (i == 1) and (tspec.no_loco ~= true)
            local yaw0 = tspec.yaw
            if yaw0 == nil then
                local x1, y1 = at(T.P, T.s)
                local x2, y2 = at(T.P, math.min(T.P.total, T.s + 200))
                yaw0 = math.deg(math.atan(y2 - y1, x2 - x1))
            end
            local st = { i = i, loco = loco, dead = false, reg = 0, brake = tspec.brake0 or 0, rev = loco and (tspec.rev or 0.6) or 0,
                slip = false, writes = 0, pitch = 0, roll = 0, yaw = yaw0, addr = addr, pos = -(i - 1) * T.gap, train = T, revw = 0 }
            local car = {}
            local props = { bIsLoco = loco, maxspeedms = 18 }
            if loco then
                props.MyRegulator = part(st, { name = "OpenPercentage", key = "reg" })
                props.MyBrake = part(st, { name = "BrakeValue", key = "brake" })
                props.MyReverser = part(st, { name = "ForwardValue", key = "rev" })
                if tspec.boiler then
                    st.bspec = tspec.boiler
                    st.pmax = tspec.boiler.pmax or 160
                    st.p = tspec.boiler.p0 or st.pmax
                    local bo = { IsValid = function() return not st.dead end,
                        GetFullName = function() return "BP_Boiler_C /Game/Maps/M.M:PersistentLevel.BP_Boiler_C_" .. tostring(st.addr) end }
                    props.MyBoiler = setmetatable(bo, { __index = function(_, kk)
                        if kk == "CurrentBoilerPressure" then return st.p end
                        if kk == "MaxBoilerPressure" then return st.pmax end
                    end })
                end
            end
            local function w(key, v, lo) st[key] = math.max(lo, math.min(1, v)); st.writes = st.writes + 1 end
            local methods = {
                IsValid = function() return not st.dead end,
                GetAddress = function() return st.addr end,
                GetFullName = function() return "BP_Car_C /Game/Maps/M.M:PersistentLevel.BP_Car_C_" .. st.addr end,
                K2_GetActorRotation = function() return { Pitch = st.pitch, Roll = st.roll, Yaw = st.yaw or 0 } end,
                K2_GetActorLocation = function() local x, y = at(T.P, T.s + st.pos); return { X = x, Y = y, Z = 0 } end,
                ControlsSetRegulatorValue = function(self, v) end,
                SetRegulatorValue = function(self, v) w("reg", v, 0) end,
                ControlsSetBrakeValue = function(self, v) w("brake", v, 0) end,
                SetBrakeValue = function(self, v) w("brake", v, 0) end,
                ControlsSetReverserValue = function(self, v) end,
                SetReverserValue = function(self, v) w("rev", v, -1); st.revw = st.revw + 1 end,
            }
            setmetatable(car, { __index = function(_, key)
                if methods[key] then return methods[key] end
                if key == "VelocityMetersPerSecond" then return T.v end
                if key == "bWheelSlip" then return st.slip end
                if key == "ThrottleInput" then return st.reg end
                if key == "BrakeInput" then return st.brake end
                if key == "ReverserInput" then return st.rev end
                return props[key]
            end })
            st.car, st.props = car, props
            T.cars[i] = st
            all[#all + 1] = st
            if loco then T.locos[#T.locos + 1] = st end
        end
        for i = 1, #T.cars - 1 do
            T.cars[i].props.CoupledCarRear = T.cars[i + 1].car
            T.cars[i + 1].props.CoupledCarFront = T.cars[i].car
        end
        trains[k] = T
    end

    -- switches
    local throws, bad_throws = {}, {}
    local function car_xy(c) local x, y = at(c.train.P, c.train.s + c.pos); return x, y end
    local function seg_dist(px, py, ax, ay, bx, by)
        local dx, dy = bx - ax, by - ay
        local L2 = dx * dx + dy * dy
        local t = L2 > 0 and math.max(0, math.min(1, ((px - ax) * dx + (py - ay) * dy) / L2)) or 0
        return math.sqrt((px - ax - dx * t) ^ 2 + (py - ay - dy * t) ^ 2)
    end
    local function sw_occupied(s)
        local fp = s.fp
        for _, c in ipairs(all) do
            if not c.dead then
                local x, y = car_xy(c)
                for k = 3, #fp - 1, 2 do
                    if seg_dist(x, y, fp[1], fp[2], fp[k], fp[k + 1]) < 700 then return true end
                end
            end
        end
        return false
    end
    for _, spec in ipairs(sc.switches or {}) do
        local s = { addr = spec.addr, state = spec.state or 0, max = spec.max or 1, fp = spec.fp or {}, dead = false, n = 0 }
        local methods = {
            IsValid = function() return not s.dead end,
            GetAddress = function() return s.addr end,
            GetFullName = function() return "BP_SplineTrack_switch_C /Game/Maps/M.M:PersistentLevel.SW_" .. s.addr end,
            SetSwitchStateDirectly = function(self, v) if not s.stuck then s.state = v end end,
        }
        s.obj = setmetatable({}, { __index = function(_, key)
            if methods[key] then return methods[key] end
            if key == "bIsSwitch" then return true end
            if key == "SwitchState" then return s.state end
            if key == "MaxSwitchState" then return s.max end
        end })
        s.id = string.format("%X", s.addr)
        switches[#switches + 1] = s
        sw_by_id[s.id] = s
    end
    local player = setmetatable({}, { __index = function(_, key)
        if key == "IsValid" then return function() return true end end
        if key == "GetFullName" then return function() return "BP_Player_Conductor_C /Game/Maps/M.M:PersistentLevel.Player_1" end end
        if key == "GetAddress" then return function() return 0x99 end end
        if key == "ServerIncreaseSplineTrackSwitchState" then
            return function(self, track)
                for _, s in ipairs(switches) do
                    if s.obj == track then
                        if s.stuck then return end
                        if sw_occupied(s) then bad_throws[#bad_throws + 1] = { id = s.id, t = clock.t } end
                        s.state = (s.state + 1) % (s.max + 1)
                        s.n = s.n + 1
                        throws[#throws + 1] = { id = s.id, t = clock.t, state = s.state }
                    end
                end
            end
        end
    end })

    FindAllOf = function(name)
        if name == "Framecar" then
            local out = {}
            for _, c in ipairs(all) do if not c.dead then out[#out + 1] = c.car end end
            return out
        end
        if name == "SplineTrack" then
            local out = {}
            for _, s in ipairs(switches) do if not s.dead then out[#out + 1] = s.obj end end
            return out
        end
        if name == "SCharacter" then return { player } end
        return nil
    end

    local function graph()
        local links = {}
        for _, c in ipairs(all) do
            if not c.dead then
                local f = util.link_id(c.car, "CoupledCarFront")
                local r = util.link_id(c.car, "CoupledCarRear")
                if f or r then
                    links[util.id_of(c.car)] = { f = f, r = r, loco = c.loco, obj = c.car,
                        reg = c.props.MyRegulator, rev = c.props.MyReverser, brake = c.props.MyBrake }
                end
            end
        end
        mu.on_graph(links)
    end
    local function feed()
        if not ap.wants_cars() then return end
        local list = {}
        for _, c in ipairs(all) do
            if not c.dead then
                local x, y = car_xy(c)
                list[#list + 1] = { id = util.id_of(c.car), x = x, y = y, v = c.train.v }
            end
        end
        ap.on_cars(list)
    end

    local function physics(T, dt)
        if T.frozen then return end
        local F, bsum, nl = 0, 0, 0
        for _, l in ipairs(T.locos) do
            l.slip = false
            if not l.dead then
                local dirn = (l.rev >= 0 and 1 or -1)
                local f = l.reg * math.min(T.F_max, T.P_max / math.max(math.abs(T.v), 1)) * math.min(1, math.abs(l.rev) / 0.5)
                if l.pmax then
                    local b = l.bspec
                    l.p = math.max(0, math.min(l.pmax, l.p + ((b.gen or 1.5) - (b.use or 2) * l.reg * math.abs(l.rev) * (0.4 + math.abs(T.v) / 8)) * dt))
                    f = f * l.p / l.pmax
                end
                F = F + f * dirn
                bsum = bsum + l.brake; nl = nl + 1
            end
        end
        local brakeF = (nl > 0 and bsum / nl or 0) * T.B_max
        if nl == 0 then brakeF = T.B_max end
        local roll = T.mass * 0.002 * G
        local a
        if math.abs(T.v) > 0.01 then
            local sgn = T.v > 0 and 1 or -1
            a = (F - sgn * (brakeF + roll)) / T.mass
            local nv = T.v + a * dt
            if nv * T.v < 0 then T.v = 0 a = 0 end
        else
            local hold = brakeF + roll
            if math.abs(F) <= hold then a = 0; T.v = 0 else a = (F - hold * (F > 0 and 1 or -1)) / T.mass end
        end
        T.v = T.v + a * dt
        T.s = T.s + T.v * dt * 100
        if T.v < -0.01 then T.backed = true end
    end

    local res = { trains = trains, mu = mu, ap = ap, dispatch = dispatch, curve = curve, commands = commands, acks = acks, logs = logs,
        util = util, config = config, clock = clock, ticks = 0, switches = switches, throws = throws, bad_throws = bad_throws }
    function res.car(k, i) return trains[k].cars[i] end
    function res.id(k, i) return util.id_of(trains[k].cars[i].car) end
    function res.sw(i) return switches[i] end
    function res.head(k) return trains[k].s end   -- loco = car 1 = routed end (centre)
    function res.tail(k) return trains[k].s - (#trains[k].cars - 1) * trains[k].gap end
    function res.feed() feed() end
    function res.occupied(i) return sw_occupied(switches[i]) end
    -- physics every 50 ms, autopilot + MU every 200 ms (like main.lua), cars + coupler graph every 1 s (export)
    function res.run(secs, hook)
        local steps = math.floor(secs / 0.05 + 0.5)
        for _ = 1, steps do
            for _, T in ipairs(trains) do physics(T, 0.05) end
            clock.t = clock.t + 0.05
            res.n = (res.n or 0) + 1
            if res.n % 20 == 0 then graph(); feed() end
            if res.n % 4 == 0 then
                if ap.active() then ap.tick(0.2); res.ticks = res.ticks + 1 end
                if mu.active() then mu.tick() end
            end
            if hook then if hook(clock.t) == true then return end end
        end
    end
    graph(); feed()
    return res
end
