-- XZX-36: cruise control and auto-stop at a route destination (host only).
-- XZX-39: several trains at once: one independent session per train, keyed by its lead loco id. Engaging on a
-- loco of a train that already has a session (its lead, a helper, or any loco coupled into the same consist)
-- replaces only that train's session; an override, arrival, derail or error on one train stops only that train.
-- Disengage takes the id of any loco of the train, or all = true (id "all") for every train.
-- XZX-37: a train with 2+ locos and MU sync on (mu.lua) is driven as one: at engage every helper's reverser is
-- set to lead reverser x relative facing, and every tick the same regulator / brake goes to the lead AND every
-- helper. Wheel slip on any loco trims the whole train; a lever moved on any loco is a manual override; a helper
-- that uncouples (coupler graph from the last export) or disappears is dropped from the run.
--
-- Cost: nothing at all while no autopilot is engaged (main.lua only calls tick() while active()). While engaged,
-- tick() runs every config.autopilot_tick_ms (200 ms) on the game thread and, per engaged train, touches only the locos it holds
-- (IsValid on the cached reference, about 8 property reads, at most two setter calls). No FindAllOf after engage.
--
-- Controls: the same host-side setters engine_control uses (commands.lua CONTROL_METHODS): regulator
-- ControlsSetRegulatorValue / SetRegulatorValue, brake ControlsSetBrakeValue / SetBrakeValue, tried in that order
-- with a readback, and the one that sticks is kept for the session. Plain cruise (no route) never writes the
-- lead's reverser: the driver sets the direction first. Auto-stop, and cruise that carries a route, set the
-- lead's reverser to match the route (front +1 / rear -1) at engage, then helpers to lead x relative facing.
-- After engage, moving the reverser counts as a manual override. XZX-44 cutoff hold may still change the
-- size of the reverser in that direction.
--
-- XZX-63: after the autopilot releases the brake, the air brakes of a long train take a long time to bleed off and the
-- brake readback can drift back toward the applied value meanwhile. That drift is not a manual override: see
-- "air brakes still bleeding off" below. While it lasts the regulator stays closed and the phase is "releasing brakes".
--
-- Manual override: the regulator, brake and reverser are read every tick and compared with what the autopilot last
-- wrote (the readback right after its own write). A difference of more than autopilot_override_eps means a player
-- moved a lever, and the autopilot lets go at once without touching anything ("manual override").
--
-- XZX-44: hold boiler pressure with the cutoff. While cruise or auto-stop drives a steam loco (one with a MyBoiler
-- that has a MaxBoilerPressure) with pressure hold on, the reverser is kept at autopilot_cutoff_cruise (0.8) in the
-- driver's direction (moved there rate-limited after engage; the driver's lever only gives the direction). It goes
-- above 0.8, up to autopilot_cutoff_max (1.0), only while the train needs more pull (below the target speed AND the
-- regulator near full, autopilot_pull_reg 0.85) and the pressure is healthy, and eases back to 0.8 after. When the
-- boiler pressure of the worst loco in the train falls below autopilot_pressure_low (0.85) x MaxBoilerPressure it
-- notches back (below 0.8 if needed, down to autopilot_cutoff_min), at most autopilot_cutoff_down_per_s, stopping
-- once the pressure is climbing again; pressure comes before pull. It returns up toward 0.8 only above
-- autopilot_pressure_ok (0.90), so it does not hunt. It only ever changes the size of the reverser in the direction
-- the driver set: never the sign, never below autopilot_cutoff_min (and never below 0.1, so never neutral). Its own
-- reverser writes are remembered (rev_w) so they are not a manual
-- override; a player move of more than 0.1 still is. Helpers (MU) get the same size x their relative facing.
-- On a stop of any kind the reverser stays where it is. Off with autopilot_hold_pressure = false, per engage
-- (hold_pressure) or live from the map (action "hold_pressure"). Reads: CurrentBoilerPressure once per tick per
-- driven steam loco (MaxBoilerPressure once at engage); nothing for a loco without a boiler.
--
-- XZX-45: a train engaged with its route (cruise or auto-stop, points + switches + pieces from the map) lines the
-- switches on it just in time and takes part in shared-track priority (dispatch.lua): every tick the dispatcher
-- gets each train's place on its own route and may set a hold point; the train then stops its front
-- autopilot_hold_short_m short of the switch / shared section with the auto-stop braking curve, stands with the
-- regulator closed and the brake on (reverser left as is), and drives on by itself once the hold clears. Routes of
-- trains not on autopilot can be "watched" (the map sends them; position from the export's car positions) so
-- the priority sees them; a train whose autopilot ends is watched from then on (it is still standing on its route).
--
-- XZX-48: slow down for sharp curves (curve.lua). The map sends the curves on the train's path as rows
-- { a_cm, b_cm, r_cm } along the polyline: with the engage for a train with a route (field curve), or for a cruise
-- with no route as a profile of the track around the loco (action "curve_ahead", refreshed by an open map page).
-- Every tick the curve cap (radius -> speed, held until the tail has left the curve, braked for beforehand) only
-- lowers the target speed; auto-stop, holds, MU, cutoff, autofire and manual override work as before. On / off per
-- engage (curve_slowdown), live (action "curve_slowdown"), default autopilot_curve_slowdown = true.
--
-- Units: speeds in m/s (VelocityMetersPerSecond), distances in game cm. The map converts to mph and feet.
local FRAME_CLASSES = { "Framecar", "AFramecar" }
local REG_METHODS = { "ControlsSetRegulatorValue", "SetRegulatorValue" }
local BRAKE_METHODS = { "ControlsSetBrakeValue", "SetBrakeValue" }
local REV_METHODS = { "ControlsSetReverserValue", "SetReverserValue" }
local G = 9.81

return function(config, util, ipc, export, mu, dispatch, curve)
    local M = {}
    local seq_n = 0        -- XZX-45: engage order (tie-break for shared track)
    local watches = {}     -- XZX-45: key (upper case) -> watched route of a train not on autopilot
    local cars_now = {}    -- XZX-45: { {id, x, y, v}, ... } from the last export (only while dispatch needs it)
    local clock = 0        -- XZX-45: seconds of autopilot ticks (retry timers, idle timers)
    local switcher = nil   -- XZX-45: function(id, state) -> ok, msg (commands.lua, the "switch" command's setter)
    local sessions = {}    -- XZX-39: lead id (upper case) -> engaged session
    local order = {}       -- lead ids in engage order (oldest first)
    local lasts = {}       -- status of recently ended sessions (oldest first, one per lead, at most LAST_MAX)
    local LAST_MAX = 8
    local function key(id) return id ~= nil and tostring(id):upper() or "" end
    local boiler_of, read_boiler   -- XZX-44 (defined with the cutoff code below)
    local autofire_mod = nil       -- XZX-47: autofire.lua (set by main.lua), only read for the status
    local note_brake_write             -- XZX-63 (defined with the brake release code below)

    local function cfg(name, default)
        local v = config[name]
        if v == nil then return default end
        return v
    end
    local function clamp(v, lo, hi)
        if v < lo then return lo end
        if v > hi then return hi end
        return v
    end

    -- ---- readback (same fields as commands.lua read_control) -----------------------------------------
    local function read_reg(s)
        if s.reg_part and util.alive(s.reg_part) then
            local v = util.read_number(s.reg_part, "OpenPercentage")
            if v ~= nil then return v end
        end
        return util.read_number(s.car, "ThrottleInput")
    end
    local function read_brake(s)
        if s.brake_part and util.alive(s.brake_part) then
            local v = util.read_number(s.brake_part, "BrakeValue")
            if v ~= nil then return v end
        end
        return util.read_number(s.car, "BrakeInput")
    end
    local function read_rev(s)
        if s.rev_part and util.alive(s.rev_part) then
            local v = util.read_number(s.rev_part, "ForwardValue") or util.read_number(s.rev_part, "DirectionValue")
            if v ~= nil then return v end
        end
        return util.read_number(s.car, "ReverserInput")
    end

    -- Calls the remembered setter, or tries the list in order until a readback matches (like do_engine).
    -- Returns ok, readback. Never raises.
    -- A method "sticks" when the readback moves to the value. A method that leaves the readback where it was
    -- (ControlsSetRegulatorValue on some locos) is skipped, so a small step cannot be mistaken for success.
    local function set_control(s, which, value)
        local methods = which == "reg" and REG_METHODS or (which == "rev" and REV_METHODS or BRAKE_METHODS)
        local reader = which == "reg" and read_reg or (which == "rev" and read_rev or read_brake)
        local key = which .. "_method"
        local order = {}
        if s[key] then order[1] = s[key] end
        for _, m in ipairs(methods) do
            if m ~= s[key] then order[#order + 1] = m end
        end
        local car = s.car
        local before = reader(s)
        local close = nil
        for _, m in ipairs(order) do
            local ok = pcall(function() car[m](car, value) end)
            if ok then
                local got = reader(s)
                if got == nil then
                    s[key] = m
                    return true, value
                end
                local moved = before == nil or math.abs(value - before) < 0.005 or math.abs(got - before) > 0.0005
                if math.abs(got - value) <= 0.05 then
                    if moved then
                        s[key] = m
                        return true, got
                    end
                    close = got
                end
                before = got
            end
        end
        -- nothing moved, but the lever already reads within 0.05 (a step finer than the game resolves)
        if close ~= nil then return true, close end
        return false, reader(s)
    end

    -- Pitch and roll in degrees from one rotation read (nil if unreadable).
    local function tilt(car)
        if not util.alive(car) then return nil, nil end   -- XZX-65: no UFunction on a destroyed car
        local ok, rot = pcall(function() return car:K2_GetActorRotation() end)
        if not ok or rot == nil then return nil, nil end
        local ok1, pitch = pcall(function() return rot.Pitch end)
        local ok2, roll = pcall(function() return rot.Roll end)
        return ok1 and tonumber(pitch) or nil, ok2 and tonumber(roll) or nil
    end

    -- ---- route polyline -------------------------------------------------------------------------------
    -- pts: { {x, y, z}, ... } in cm. Returns { x = {}, y = {}, z = {}, cum = {}, n, total } or nil, why.
    local function make_route(pts)
        if type(pts) ~= "table" or #pts < 2 then return nil, "route needs at least 2 points" end
        local r = { x = {}, y = {}, z = {}, cum = {}, n = 0, total = 0 }
        for i = 1, #pts do
            local p = pts[i]
            local x = type(p) == "table" and tonumber(p[1]) or nil
            local y = type(p) == "table" and tonumber(p[2]) or nil
            if x == nil or y == nil then return nil, "bad route point " .. i end
            local z = tonumber(p[3]) or (r.n > 0 and r.z[r.n] or 0)
            if r.n == 0 or math.abs(x - r.x[r.n]) + math.abs(y - r.y[r.n]) > 1 then
                r.n = r.n + 1
                r.x[r.n], r.y[r.n], r.z[r.n] = x, y, z
                r.cum[r.n] = r.n == 1 and 0 or (r.cum[r.n - 1] + math.sqrt((x - r.x[r.n - 1]) ^ 2 + (y - r.y[r.n - 1]) ^ 2))
            end
        end
        if r.n < 2 then return nil, "route too short" end
        r.total = r.cum[r.n]
        return r
    end

    -- Closest point on segments [from, to] of the route to (x, y): along (cm from start), lateral (cm), segment.
    local function seg_proj(r, i, x, y)
        local ax, ay = r.x[i], r.y[i]
        local dx, dy = r.x[i + 1] - ax, r.y[i + 1] - ay
        local L2 = dx * dx + dy * dy
        local t = 0
        if L2 > 0 then t = clamp(((x - ax) * dx + (y - ay) * dy) / L2, 0, 1) end
        local px, py = ax + dx * t, ay + dy * t
        return math.sqrt((x - px) ^ 2 + (y - py) ^ 2), r.cum[i] + math.sqrt(L2) * t
    end
    -- Nearest point of the polyline (segments from..to): along, lateral distance, segment.
    -- XZX-50: a route can run over the same track twice (a loop back through a switch, a balloon loop's stem), so
    -- points within 30 cm of the nearest one are ties: the one within 20 m of near (the last known position) wins,
    -- else the one closest to it; with no near (engage) the earliest along the route.
    -- expect / reach (optional): where this tick's travel puts the train if it keeps following the route
    -- (near + speed * dt), and how far from near a candidate may be. A wye, switchback or reversing loop runs
    -- back over the same rails, so the outbound leg and the return leg are the same point. Both sit inside the
    -- 20 m band at the turnaround and the earlier one used to win, which made the remaining distance grow and
    -- auto-stop say the train was moving away from the destination. The pass that matches `expect` is the one
    -- the train is actually on. A later pass it has not reached is farther from `expect` than `reach` allows,
    -- so backing up before the turnaround still projects onto this pass.
    local function project(r, x, y, from, to, near, expect, reach)
        local lo, hi = math.max(1, from), math.min(r.n - 1, to)
        local best_d = nil
        for i = lo, hi do
            local d = seg_proj(r, i, x, y)
            if best_d == nil or d < best_d then best_d = d end
        end
        if best_d == nil then return nil, nil, nil end
        local tie = best_d + 30
        -- 5 m: projection vs the distance travelled this tick (speed is sampled at the end of the step)
        local match = 500
        if near ~= nil and expect ~= nil then
            local ba, bd, bs, be = nil, nil, nil, nil
            for i = lo, hi do
                local d, al = seg_proj(r, i, x, y)
                if d <= tie and (reach == nil or math.abs(al - near) <= reach) then
                    local err = math.abs(al - expect)
                    if err <= match and (be == nil or err < be or (err == be and al > ba)) then
                        ba, bd, bs, be = al, d, i, err
                    end
                end
            end
            if ba ~= nil then return ba, bd, bs end
        end
        if near == nil then
            for i = lo, hi do
                local d, al = seg_proj(r, i, x, y)
                if d <= tie and (near == nil or al < near) then near = al end
            end
        end
        local bk, bd, ba, bs = nil, nil, nil, nil
        for i = lo, hi do
            local d, al = seg_proj(r, i, x, y)
            if d <= tie then
                local k = math.max(0, math.abs(al - near) - 2000)
                if bk == nil or k < bk or (k == bk and d < bd) then bk, bd, ba, bs = k, d, al, i end
            end
        end
        return ba, bd, bs
    end

    -- Position at a distance along the route (linear between points).
    local function xy_at(r, along)
        local i = 1
        while i < r.n - 1 and r.cum[i + 1] < along do i = i + 1 end
        local L = r.cum[i + 1] - r.cum[i]
        local t = L > 0 and clamp((along - r.cum[i]) / L, 0, 1) or 0
        return r.x[i] + (r.x[i + 1] - r.x[i]) * t, r.y[i] + (r.y[i + 1] - r.y[i]) * t
    end
    -- +1 if the route leaves out the loco's front, -1 if it leaves out the rear. Yaw 0 = +X, same as the map.
    -- Uses the current polyline segment so a fold a few metres ahead (switchback apex) does not flip the heading.
    local function route_rev_dir(car, r, along, seg)
        local yaw = util.actor_yaw(car)
        if yaw == nil then return nil, "loco facing not readable" end
        local i = clamp(seg or 1, 1, r.n - 1)
        local rx, ry = r.x[i + 1] - r.x[i], r.y[i + 1] - r.y[i]
        if math.abs(rx) + math.abs(ry) < 1 and i < r.n - 1 then
            i = i + 1
            rx, ry = r.x[i + 1] - r.x[i], r.y[i + 1] - r.y[i]
        end
        if math.abs(rx) + math.abs(ry) < 1 and i > 1 then
            i = i - 1
            rx, ry = r.x[i + 1] - r.x[i], r.y[i + 1] - r.y[i]
        end
        local rlen = math.sqrt(rx * rx + ry * ry)
        if rlen < 1 then return nil, "route too short to tell the direction" end
        local rad = yaw * math.pi / 180
        local dot = (math.cos(rad) * rx + math.sin(rad) * ry) / rlen
        if math.abs(dot) < 0.2 then return nil, "could not tell whether the route leaves the loco's front or rear" end
        return dot >= 0 and 1 or -1
    end
    -- Write the lead reverser and remember the readback as rev_w (not a manual override).
    local function write_lead_rev(s, value)
        local ok, got = set_control(s, "rev", value)
        local now = read_rev(s)
        if now ~= nil then s.rev_w = now elseif ok then s.rev_w = got end
        if not ok then return false, "could not set the reverser" end
        s.rev0 = s.rev_w or value
        return true
    end

    -- Elevation at a distance along the route (linear between points).
    local function z_at(r, along, seg_hint)
        local i = clamp(seg_hint or 1, 1, r.n - 1)
        while i < r.n - 1 and r.cum[i + 1] < along do i = i + 1 end
        while i > 1 and r.cum[i] > along do i = i - 1 end
        local L = r.cum[i + 1] - r.cum[i]
        local t = L > 0 and clamp((along - r.cum[i]) / L, 0, 1) or 0
        return r.z[i] + (r.z[i + 1] - r.z[i]) * t
    end

    -- ---- status ---------------------------------------------------------------------------------------
    local function round1(v) return v and math.floor(v * 10 + 0.5) / 10 or nil end
    local function status_of(s)
        return {
            active = s.active, id = s.id, mode = s.mode, phase = s.phase, reason = s.reason or "",
            target_ms = round1(s.target_ms), limit_ms = round1(s.v_target), speed_ms = round1(s.v), remaining_cm = s.remaining and math.floor(s.remaining + 0.5) or nil,
            regulator = s.reg_w and math.floor(s.reg_w * 100 + 0.5) / 100 or nil,
            brake = s.brake_w and math.floor(s.brake_w * 100 + 0.5) / 100 or nil,
            decel = s.decel and math.floor(s.decel * 1000 + 0.5) / 1000 or nil,
            since = s.since, ended = s.ended,
            loco_count = 1 + #(s.helpers or {}), helpers = s.helpers_status or {},
            -- XZX-44
            hold_pressure = s.hold == true, cutoff_state = s.cut_state,
            cutoff = s.rev_w and math.floor(math.abs(s.rev_w) * 100 + 0.5) / 100 or nil,
            cutoff_max = s.steam and s.cut_limit and math.floor(s.cut_limit * 100 + 0.5) / 100 or nil,
            cutoff_min = s.steam and s.cut_floor and math.floor(s.cut_floor * 100 + 0.5) / 100 or nil,
            boiler_psi = s.psi and math.floor(s.psi * 10 + 0.5) / 10 or nil,
            boiler_max_psi = s.psi_max and math.floor(s.psi_max * 10 + 0.5) / 10 or nil,
            boiler_pct = s.pfrac and math.floor(s.pfrac * 100 + 0.5) or nil,
            -- XZX-45
            has_route = s.disp ~= nil or nil, line_ahead = s.disp and s.disp.line_ahead or nil,
            holding_for = s.active and s.hold_for or nil, hold_reason = s.active and s.hold_why or nil,
            hold_cm = s.active and s.hold_head and s.disp and math.floor(s.hold_head - (s.along or 0) - s.disp.head_off + 0.5) or nil,
            -- XZX-47 (worst loco of the train)
            autofire_state = s.active and s.fire and s.fire.state or nil,
            autofire_water = s.active and s.fire and s.fire.wstate or nil,
            firebox_pct = s.active and s.fire and s.fire.firebox_pct or nil,
            tender_fuel = s.active and s.fire and s.fire.tender_fuel or nil,
            -- XZX-48
            curve_slowdown = curve and (s.curve_on ~= false),
            curve_state = s.active and s.curve_state or nil,
            curve_limit_ms = s.active and round1(s.curve_limit) or nil,
            curve_cap_ms = s.active and round1(s.curve_cap) or nil,
            curve_src = s.active and ((s.route and s.curve and "route") or (s.ahead and "ahead")) or nil,
            curve_ahead_sig = s.active and s.ahead and s.ahead.sig or nil,
            -- XZX-63
            brake_release_pct = s.active and s.rel_pct or nil,
            brake_release_left_s = s.active and s.rel_left or nil,
            brake_release_cars = s.active and s.rel_cars or nil,
            -- multi-leg stop-and-reverse
            leg = s.legs_n and s.legs_n > 1 and s.leg or nil,
            legs_n = s.legs_n and s.legs_n > 1 and s.legs_n or nil,
        }
    end
    -- XZX-37: { {id, facing}, ... } of the helpers driven with the lead
    local function helpers_status(s)
        local out = {}
        for _, h in ipairs(s.helpers or {}) do out[#out + 1] = { id = h.id, facing = h.rel } end
        s.helpers_status = out
    end
    -- XZX-39: ---- the session table ---------------------------------------------------------------------
    local function count() return #order end
    local function each()            -- snapshot, safe while sessions end
        local out = {}
        for _, k in ipairs(order) do if sessions[k] then out[#out + 1] = sessions[k] end end
        return out
    end
    local function add_session(s)
        local k = key(s.id)
        if not sessions[k] then order[#order + 1] = k end
        sessions[k] = s
    end
    local function remove_session(s)
        local k = key(s.id)
        if sessions[k] ~= s then return false end
        sessions[k] = nil
        for i = #order, 1, -1 do if order[i] == k then table.remove(order, i) end end
        return true
    end
    local function record_last(st)
        local k = key(st.id)
        for i = #lasts, 1, -1 do if key(lasts[i].id) == k then table.remove(lasts, i) end end
        lasts[#lasts + 1] = st
        while #lasts > LAST_MAX do table.remove(lasts, 1) end
    end
    -- does session s drive loco id (its lead or one of its helpers)?
    local function holds(s, id)
        local want = key(id)
        if want == "" then return false end
        if key(s.id) == want then return true end
        for _, h in ipairs(s.helpers or {}) do
            if key(h.id) == want then return true end
        end
        return false
    end
    -- The session of the train loco id belongs to: lead, helper, or (with mu.lua) any loco in the same consist.
    local function session_for(id)
        if id == nil then return nil end
        for _, s in ipairs(each()) do
            if holds(s, id) then return s end
        end
        if mu and mu.consist_of then
            local c = mu.consist_of(id)
            if c then
                for _, s in ipairs(each()) do
                    if mu.consist_of(s.id) == c then return s end
                end
            end
        end
        return nil
    end
    local function last_for(id)
        local want = key(id)
        for i = #lasts, 1, -1 do
            local st = lasts[i]
            if key(st.id) == want then return st end
            for _, h in ipairs(st.helpers or {}) do if key(h.id) == want then return st end end
        end
        return nil
    end

    -- M.status(id): that train's session (or its last end). Without id: the newest engaged session, else the
    -- newest ended one (what the single-train map and the tests read).
    function M.status(id)
        if id ~= nil then
            local s = session_for(id)
            if s then return status_of(s) end
            return last_for(id) or { active = false }
        end
        if #order > 0 then return status_of(sessions[order[#order]]) end
        if #lasts > 0 then return lasts[#lasts] end
        return { active = false }
    end
    local STATUS_KEYS = { "active", "id", "mode", "phase", "reason", "target_ms", "limit_ms", "speed_ms", "remaining_cm",
        "regulator", "brake", "decel", "since", "ended", "loco_count",
        "hold_pressure", "cutoff_state", "cutoff", "cutoff_max", "cutoff_min", "boiler_psi", "boiler_max_psi", "boiler_pct",
        "has_route", "line_ahead", "holding_for", "hold_reason", "hold_cm",
        "autofire_state", "autofire_water", "firebox_pct", "tender_fuel",   -- XZX-47 (were missing from world.json)
        "curve_slowdown", "curve_state", "curve_limit_ms", "curve_cap_ms", "curve_src", "curve_ahead_sig",   -- XZX-48
        "brake_release_pct", "brake_release_left_s", "brake_release_cars",   -- XZX-63
        "leg", "legs_n" }
    local function omap_of(st)
        local kv = {}
        for _, k in ipairs(STATUS_KEYS) do
            if st[k] ~= nil then kv[#kv + 1] = { k, st[k] } end
        end
        if st.helpers and #st.helpers > 0 then
            local hs = {}
            for _, h in ipairs(st.helpers) do hs[#hs + 1] = util.omap({ { "id", h.id }, { "facing", h.facing } }) end
            kv[#kv + 1] = { "helpers", util.arr(hs) }
        end
        if st.active == nil then kv[#kv + 1] = { "active", false } end
        return util.omap(kv)
    end
    -- omap for world.json "autopilot" (one block, kept for older maps)
    function M.status_omap(id) return omap_of(M.status(id)) end
    -- XZX-39: world.json "autopilots": every engaged session, then the recent ends of trains not engaged again
    function M.list_omap()
        local out, seen = {}, {}
        for _, s in ipairs(each()) do
            out[#out + 1] = omap_of(status_of(s))
            seen[key(s.id)] = true
        end
        for i = #lasts, 1, -1 do
            local st = lasts[i]
            if not seen[key(st.id)] then
                seen[key(st.id)] = true
                out[#out + 1] = omap_of(st)
            end
        end
        return util.arr(out)
    end
    function M.count() return #order end

    function M.active() return #order > 0 end
    -- XZX-37: is loco `id` driven by an autopilot (a lead or one of its helpers)? mu.lua stays off those consists only.
    function M.drives(id)
        if id == nil then return false end
        for _, s in ipairs(each()) do
            if holds(s, id) then return true end
        end
        return false
    end

    -- action: "none" (manual override / loco gone: touch nothing), "coast" (regulator 0),
    -- "safe" (regulator 0 + autopilot_safe_brake), "arrived" (regulator 0 + full brake)
    -- XZX-39: s.skip = { [ID] = true } locos a replacing session now drives: never written here.
    local to_watch, watch_command   -- XZX-45 (defined with the dispatch code below)
    local function stop(s, reason, action, phase, ok)
        if not s or not remove_session(s) then return end
        -- XZX-45: its shared-track claims go at once; the route stays watched (the train still stands on it)
        local reset = phase == "world"
        if reset then phase = "disengaged" end
        if dispatch then pcall(dispatch.release, key(s.id)) end
        if to_watch and not reset then pcall(to_watch, s) end
        local skip = s.skip or {}
        local wrote = ""
        if action ~= "none" and util.alive(s.car) and not skip[key(s.id)] then
            local okr, r = set_control(s, "reg", 0)
            wrote = " regulator " .. (okr and string.format("%.2f", r) or "not set")
            s.reg_w = okr and r or s.reg_w
            local b = nil
            if action == "safe" then b = cfg("autopilot_safe_brake", 0.8) end
            if action == "arrived" then b = 1 end
            if b then
                local okb, bv = set_control(s, "brake", b)
                wrote = wrote .. ", brake " .. (okb and string.format("%.2f", bv) or "not set")
                s.brake_w = okb and bv or s.brake_w
            end
            for _, h in ipairs(s.helpers or {}) do
                if util.alive(h.car) and not skip[key(h.id)] then
                    set_control(h, "reg", 0)
                    if b then set_control(h, "brake", b) end
                end
            end
            if s.helpers and #s.helpers > 0 then wrote = wrote .. string.format(" (and %d helper loco(s))", #s.helpers) end
        end
        s.active = false
        s.phase = phase or "disengaged"
        s.reason = reason
        s.ended = os.time()
        record_last(status_of(s))
        local msg = string.format("%s %s (%s)%s", s.mode, s.phase, reason, wrote)
        util.log("autopilot: " .. msg .. " loco " .. tostring(s.id))
        pcall(ipc.ack, export.boot_id(), 0, "autopilot", ok ~= false, msg .. " loco " .. tostring(s.id))
    end

    -- XZX-44: ---- boiler pressure and cutoff ------------------------------------------------------------
    -- A steam loco's boiler: Framecar.MyBoiler (ABoiler) with MaxBoilerPressure > 0 (psi; the game's wiki lists the
    -- same numbers in psi). bHasUnlimitedSteam (never drops) counts as no boiler to manage. Read once at engage.
    function boiler_of(car)
        local b = util.child(car, "MyBoiler")
        if not b then return nil, nil end
        local pmax = util.read_number(b, "MaxBoilerPressure")
        if not pmax or pmax <= 0 then return nil, nil end
        if util.read_bool_opt(b, "bHasUnlimitedSteam") == true then return nil, nil end
        return b, pmax
    end
    -- The lowest boiler (as a share of its own max) in the train: s.pfrac, s.psi, s.psi_max. One read per steam loco.
    function read_boiler(s)
        local wf, wp, wm = nil, nil, nil
        local function one(L)
            if not L.boiler then return end
            local p = util.read_number(L.boiler, "CurrentBoilerPressure")
            if p == nil then return end
            local f = p / L.pmax
            if wf == nil or f < wf then wf, wp, wm = f, p, L.pmax end
        end
        one(s)
        for _, h in ipairs(s.helpers or {}) do one(h) end
        s.pfrac, s.psi, s.psi_max = wf, wp, wm
        return wf
    end
    -- Sets the reverser size mag (sign = the driver's) on the lead and x facing on every helper; remembers each
    -- readback as rev_w so the override check does not see it. A setter that does not stick turns the hold off
    -- for this run (the autopilot goes on driving with the reverser where it is).
    local function write_cutoff(s, mag)
        local ok, got = set_control(s, "rev", s.dir * mag)
        local now = read_rev(s)
        if now ~= nil then s.rev_w = now elseif ok then s.rev_w = got end
        local bad = not ok
        for _, h in ipairs(s.helpers or {}) do
            local okh, goth = set_control(h, "rev", s.dir * mag * h.rel)
            local nh = read_rev(h)
            if nh ~= nil then h.rev_w = nh elseif okh then h.rev_w = goth end
            if not okh then bad = true end
        end
        if bad then
            s.cut_dead = true
            s.cut_state = "setter failed"
            util.log("autopilot: reverser setter did not stick, hold pressure off for this run loco " .. tostring(s.id))
        end
        return not bad
    end
    -- One cutoff step (every tick while engaged). s.need_pull is from the previous tick's control step.
    -- XZX-44b: baseline 0.8; above it only for extra pull with healthy pressure; below it to keep pressure over 85%.
    local function manage_cutoff(s, dt)
        if not s.steam then return end
        local frac = read_boiler(s)
        if not s.hold or s.cut_dead or frac == nil then
            if not s.hold then s.cut_state = "off" end
            return
        end
        local low = cfg("autopilot_pressure_low", 0.85)
        local okp = math.max(low + 0.02, cfg("autopilot_pressure_ok", 0.90))
        local base = clamp(cfg("autopilot_cutoff_cruise", 0.8), 0.1, 1)
        local top = clamp(cfg("autopilot_cutoff_max", 1.0), base, 1)
        local floor = math.min(s.cut_floor, base)
        local down = cfg("autopilot_cutoff_down_per_s", 0.05)
        local up = cfg("autopilot_cutoff_up_per_s", 0.03)
        local cut = clamp(s.cut or math.abs(s.rev_w or s.rev0), 0, top)
        -- pressure trend (share of max per second, smoothed): notching stops once the pressure is climbing again,
        -- so the cutoff settles where the boiler keeps up instead of running down to the floor
        if s.pfrac_prev and dt > 0 then
            local tr = (frac - s.pfrac_prev) / dt
            s.ptrend = s.ptrend and (0.7 * s.ptrend + 0.3 * tr) or tr
        end
        s.pfrac_prev = frac
        local trend = s.ptrend or 0
        local extra = s.need_pull == true
        if frac < low then
            -- pressure first: notch back, even while the train needs pull (never below the floor, never below
            -- where it already is if the driver left it under the floor)
            if trend < cfg("autopilot_pressure_rise", 0.001) and cut > floor then
                cut = math.max(floor, cut - down * dt)
            end
            s.cut_limit = base
            s.cut_state = cut <= floor + 1e-6 and "at floor" or "saving steam"
        elseif frac >= okp and trend > -0.002 then
            -- healthy pressure
            if cut < base - 1e-6 then
                cut = math.min(base, cut + up * dt)
                s.cut_limit = base
                s.cut_state = "recovering"
            elseif extra then
                cut = math.min(top, cut + up * dt)
                s.cut_limit = top
                s.cut_state = "extra power"
            elseif cut > base + 1e-6 then
                cut = math.max(base, cut - down * dt)
                s.cut_limit = base
                s.cut_state = "easing to 80%"
            else
                cut = base
                s.cut_limit = base
                s.cut_state = "holding 80%"
            end
        else
            -- between low and ok (hysteresis): hold, but extra cutoff is given back, and a driver's setting above
            -- the baseline still comes down to it
            if cut > base + 1e-6 and (not extra or frac < okp) then
                cut = math.max(base, cut - down * dt)
                s.cut_state = "easing to 80%"
            else
                s.cut_state = cut > base + 0.005 and "extra power" or "holding"
            end
            s.cut_limit = (extra and frac >= okp and cut > base + 0.005) and top or base
        end
        s.cut = cut
        local written = math.abs(s.rev_w or (s.dir * math.abs(s.rev0)))
        local step_min = cfg("autopilot_cutoff_write_step", 0.02)
        local d = math.abs(cut - written)
        local at_end = cut <= floor + 1e-6 or math.abs(cut - base) < 1e-6 or cut >= top - 1e-6
        if d >= step_min or (d > 0.005 and at_end) then
            write_cutoff(s, cut)
        end
    end

    -- ---- engage / disengage (from the autopilot command, host checked by commands.run) ----------------
    local function find_car(id)
        local want = tostring(id or ""):upper()
        if want == "" then return nil end
        local list = util.find_first(FRAME_CLASSES)
        for i = 1, #list do
            local hid = util.id_of(list[i])
            if hid and hid:upper() == want then return list[i] end
        end
        return nil
    end

    function M.command(args)
        if cfg("allow_autopilot", true) ~= true then return false, "autopilot is turned off (allow_autopilot)" end
        local action = tostring(args.action or "engage")
        if action == "disengage" then
            if count() == 0 then return true, "autopilot was not engaged" end
            -- XZX-39: all = true (or id "all"): every train
            if args.all == true or key(args.id) == "ALL" then
                local n = 0
                for _, s in ipairs(each()) do
                    stop(s, "disengaged from the map (all)", "coast", "disengaged", true)
                    n = n + 1
                end
                return true, string.format("disengaged %d autopilot%s, regulators closed", n, n == 1 and "" or "s")
            end
            local s
            if args.id ~= nil and tostring(args.id) ~= "" then
                s = session_for(args.id)
                if not s then
                    return false, string.format("no autopilot on that loco's train (%d other train%s on autopilot)", count(), count() == 1 and "" or "s")
                end
            elseif count() == 1 then
                s = sessions[order[1]]
            else
                return false, string.format("%d trains are on autopilot: give the loco id, or all", count())
            end
            stop(s, "disengaged from the map", "coast", "disengaged", true)
            return true, "disengaged, regulator closed (loco " .. tostring(s.id) .. ")"
        end
        -- XZX-44: switch the cutoff pressure hold on / off for one running train (the reverser is not moved)
        if action == "hold_pressure" then
            if type(args.enabled) ~= "boolean" then return false, "enabled must be true or false" end
            local s = args.id ~= nil and tostring(args.id) ~= "" and session_for(args.id) or nil
            if not s then return false, "no autopilot on that loco's train" end
            s.hold = args.enabled
            if not s.steam then
                s.cut_state = "no boiler"
                return true, string.format("hold pressure %s (no boiler on this train, nothing to do) loco %s", s.hold and "on" or "off", tostring(s.id))
            end
            s.cut_state = s.hold and (s.cut_dead and "setter failed" or "holding") or "off"
            -- resume from where the reverser is now (on: it then moves toward the 0.8 baseline rate-limited)
            s.cut = math.abs(s.rev_w or s.rev0)
            local msg = string.format("hold pressure %s, reverser stays at %.2f (moves toward %.2f while on) loco %s",
                s.hold and "on" or "off", s.rev_w or s.rev0, cfg("autopilot_cutoff_cruise", 0.8), tostring(s.id))
            util.log("autopilot: " .. msg)
            return true, msg
        end
        -- XZX-45: approach-time lining on / off for one running train; watch / unwatch the route of a train that is
        -- not on autopilot (the map sends it so shared-track priority knows where that train is going)
        if action == "line_ahead" then
            if type(args.enabled) ~= "boolean" then return false, "enabled must be true or false" end
            local s = args.id ~= nil and tostring(args.id) ~= "" and session_for(args.id) or nil
            if not s then return false, "no autopilot on that loco's train" end
            if not s.disp then return false, "this train's autopilot has no route (engage it from the route panel)" end
            s.disp.line_ahead = args.enabled
            local msg = string.format("line switches as the train approaches %s loco %s", args.enabled and "on" or "off", tostring(s.id))
            util.log("autopilot: " .. msg)
            return true, msg
        end
        -- XZX-48: curve slowdown on / off for one running train; the curve profile around a cruising loco with no route
        if action == "curve_slowdown" then
            if type(args.enabled) ~= "boolean" then return false, "enabled must be true or false" end
            local s = args.id ~= nil and tostring(args.id) ~= "" and session_for(args.id) or nil
            if not s then return false, "no autopilot on that loco's train" end
            if not curve then return false, "curve slowdown is not available in this RRWorld build" end
            s.curve_on = args.enabled
            local msg = string.format("slow for sharp curves %s loco %s", args.enabled and "on" or "off", tostring(s.id))
            util.log("autopilot: " .. msg)
            return true, msg
        end
        if action == "curve_ahead" then
            local s = args.id ~= nil and tostring(args.id) ~= "" and session_for(args.id) or nil
            if not s then return false, "no autopilot on that loco's train" end
            if not curve then return false, "curve slowdown is not available in this RRWorld build" end
            if s.route then return true, "this train drives its route's own curve profile" end
            local r, why = make_route(args.points)
            if not r then return false, why end
            local segs, why2 = curve.parse(args.curve)
            if not segs then return false, why2 end
            local ext = args.ext
            local lo = type(ext) == "table" and tonumber(ext[1]) or nil
            local hi = type(ext) == "table" and tonumber(ext[2]) or nil
            if not lo or not hi or lo > hi then return false, "bad train extent" end
            local x, y = util.actor_pos(s.car)
            if x == nil then return false, "loco position not readable" end
            local along, lat, seg = project(r, x, y, 1, r.n - 1)
            if lat > cfg("autopilot_curve_off_cm", 800) then return false, string.format("the loco is %.0f m from the curve profile", lat / 100) end
            local old = s.ahead
            s.ahead = { r = r, segs = segs, lo = lo, hi = hi, sig = args.sig ~= nil and tostring(args.sig) or nil,
                seg = seg, along = along, ref = along, off = 0 }
            -- keep the direction of travel when the new profile runs the same way as the old one
            if old and old.dir and old.r and old.seg then
                local i = math.min(old.seg, old.r.n - 1)
                local ox, oy = old.r.x[i + 1] - old.r.x[i], old.r.y[i + 1] - old.r.y[i]
                local nx, ny = r.x[seg + 1] - r.x[seg], r.y[seg + 1] - r.y[seg]
                s.ahead.dir = (ox * nx + oy * ny) >= 0 and old.dir or -old.dir
            end
            return true, string.format("curve profile: %d curve%s to slow for within %.1f km loco %s", #segs, #segs == 1 and "" or "s",
                r.total / 100000, tostring(s.id))
        end
        if action == "watch" then return watch_command(args) end
        if action == "unwatch" then
            local k = key(args.id)
            if watches[k] then
                watches[k] = nil
                if dispatch then pcall(dispatch.release, k) end
                return true, "no longer watching " .. k
            end
            return true, "was not watching " .. k
        end
        if action ~= "engage" then return false, "bad action" end
        local mode = tostring(args.mode or "cruise")
        if mode ~= "cruise" and mode ~= "auto_stop" then return false, "bad mode" end
        local target = tonumber(args.target_ms)
        local vmax = cfg("autopilot_max_ms", 20)
        if not target or target < 0.5 or target > vmax then
            return false, string.format("target speed must be 0.5..%g m/s", vmax)
        end
        local car = find_car(args.id)
        if not car then return false, "loco not found" end
        if not util.read_bool(car, "bIsLoco") then return false, "not a locomotive" end
        local loco_max = util.read_number(car, "maxspeedms")
        if loco_max and loco_max > 1 and target > loco_max then target = loco_max end
        local s = {
            car = car, id = util.id_of(car), mode = mode, target_ms = target, active = true, phase = "accelerating",
            reg_part = util.child(car, "MyRegulator"), brake_part = util.child(car, "MyBrake"),
            rev_part = util.child(car, "MyReverser"), since = os.time(), slip_t = 0, recover = false, reg_cap = 1,
            stuck_t = 0, off_n = 0, away_n = 0, seg = 1,
        }
        s.reg_w = read_reg(s)
        s.brake_w = read_brake(s)
        s.rev0 = read_rev(s)
        if s.reg_w == nil then return false, "regulator not readable on this loco" end
        if s.brake_w == nil then return false, "brake not readable on this loco" end
        if s.rev0 == nil then return false, "reverser not readable on this loco" end
        s.reg_cmd, s.brake_cmd = s.reg_w, s.brake_w
        s.rev_w = s.rev0
        s.cut_floor = math.max(cfg("autopilot_cutoff_min", 0.2), 0.1)
        s.cut_limit = clamp(cfg("autopilot_cutoff_cruise", 0.8), 0.1, 1)
        if args.hold_pressure ~= nil then s.hold = args.hold_pressure == true
        else s.hold = cfg("autopilot_hold_pressure", true) == true end
        s.boiler, s.pmax = boiler_of(car)
        s.pitch0, s.roll0 = tilt(car)
        -- XZX-48: curve slowdown (default autopilot_curve_slowdown)
        if args.curve_slowdown ~= nil then s.curve_on = args.curve_slowdown == true
        else s.curve_on = cfg("autopilot_curve_slowdown", true) ~= false end
        -- XZX-36 auto-stop: the route is required. XZX-45: cruise may carry the train's route too (then it lines the
        -- switches on it as it approaches them and holds short for shared track, but does not stop at the end).
        if mode == "auto_stop" or args.points ~= nil then
            local r, why = make_route(args.points)
            if not r then return false, why end
            local x, y = util.actor_pos(car)
            if x == nil then return false, "loco position not readable" end
            local along, lat, seg = project(r, x, y, 1, r.n - 1)
            if lat > cfg("autopilot_off_route_cm", 1500) then
                return false, string.format("the loco is %.0f m from the route; trace the route again", lat / 100)
            end
            r.stop_at = mode == "auto_stop" and clamp(tonumber(args.stop_cm) or r.total, 0, r.total) or r.total
            s.route, s.seg, s.along = r, seg, along
            s.tol = clamp(tonumber(args.tol_cm) or cfg("autopilot_stop_tolerance_cm", 300), 50, 3000)
            if mode == "auto_stop" then
                s.remaining = r.stop_at - along
                s.best_remaining = s.remaining
                if s.remaining <= s.tol then return false, "already at the destination" end
            end
            -- conservative braking estimate (m/s^2): the configured value, less when the loco is small for the train
            local decel = cfg("autopilot_decel_ms2", 0.15)
            local lm, tm = tonumber(args.loco_mass_kg), tonumber(args.train_mass_kg)
            if lm and tm and tm > 0 and lm > 0 then decel = decel * clamp(3 * lm / tm, 0.2, 1) end
            s.decel = decel
            s.decel_max = decel
            -- XZX-45: switches and track pieces on the route (approach-time lining, shared-track priority)
            if dispatch then
                local d, why2 = dispatch.parse(args)
                if why2 then return false, "route: " .. why2 end
                -- XZX-50: a loop back through a switch on the other leg that is too short for this train
                if d and d.loop_err then return false, "route: " .. d.loop_err end
                if d then
                    if args.head_cm == nil and mode == "auto_stop" then d.head_off = math.max(0, r.total - r.stop_at) end
                    s.disp = d
                end
            end
            -- XZX-48: the route's sharp curves (along this polyline); the train spans [head - train, head] from the loco
            if curve and args.curve ~= nil then
                local segs, why3 = curve.parse(args.curve)
                if not segs then return false, "route: " .. why3 end
                local head = tonumber(args.head_cm) or 0
                local train = tonumber(args.train_cm) or head
                local half = cfg("autopilot_car_half_m", 7) * 100
                s.curve = { segs = segs, lo = head - train - half, hi = head + half }
            end
            -- Set the reverser to the route: +1 out the loco's front, -1 out the rear.
            local want, whyd = route_rev_dir(car, r, along, seg)
            if not want then return false, whyd end
            local minr = cfg("autopilot_min_reverser", 0.1)
            local cur_dir = math.abs(s.rev0) >= minr and (s.rev0 >= 0 and 1 or -1) or 0
            local spd = math.abs(util.read_number(car, "VelocityMetersPerSecond") or 0)
            -- Already rolling the wrong way: flipping the reverser at speed is unsafe; ask the driver to stop.
            if spd > cfg("autopilot_rev_set_max_ms", 2.0) and cur_dir ~= want then
                return false, "stop the train first (under 4 mph); it is moving and the reverser is not set for this route"
            end
            if cur_dir ~= want then
                local mag
                if cur_dir ~= 0 then mag = math.abs(s.rev0)
                elseif s.hold and s.boiler then mag = cfg("autopilot_cutoff_cruise", 0.8)
                else mag = 1.0 end
                local okw, whyw = write_lead_rev(s, want * mag)
                if not okw then return false, whyw end
            end
        elseif math.abs(s.rev0) < cfg("autopilot_min_reverser", 0.1) then
            return false, "put the reverser in gear (the direction to drive) first; the autopilot never moves it"
        end
        -- XZX-44: cutoff pressure hold. The reverser sign at engage is the driving direction and never changes
        -- after that. With the hold on the reverser is moved (rate-limited) to the 0.8 baseline.
        s.rev_w = s.rev0
        s.dir = s.rev0 >= 0 and 1 or -1
        s.cut_set = math.abs(s.rev0)
        s.cut = s.cut_set
        -- XZX-37: the other locos of the train (MU sync on): reverser = lead x relative facing, same regulator / brake
        s.helpers = {}
        if mu and mu.helpers_for then
            for _, h in ipairs(mu.helpers_for(s.id) or {}) do
                local label = "#" .. tostring(h.n or "?") .. " " .. tostring(h.id)
                local hr = { car = h.car, id = h.id, rel = h.rel, n = h.n, label = label,
                    reg_part = h.reg_part, brake_part = h.brake_part, rev_part = h.rev_part }
                local want = s.rev0 * h.rel
                local rv = read_rev(hr)
                if rv == nil then return false, "reverser not readable on helper loco " .. label end
                if math.abs(rv - want) > 0.05 then
                    local ok, got = set_control(hr, "rev", want)
                    if not ok then return false, "could not set the reverser on helper loco " .. label .. " (MU)" end
                    rv = got
                end
                hr.rev0 = rv
                hr.rev_w = rv
                hr.boiler, hr.pmax = boiler_of(h.car)
                local okr, gr = set_control(hr, "reg", s.reg_w)
                local prevb = read_brake(hr)
                local okb, gb = set_control(hr, "brake", s.brake_w)
                if not okr or not okb then return false, "could not set the levers on helper loco " .. label .. " (MU)" end
                hr.reg_w, hr.brake_w = gr, gb
                note_brake_write(s, hr, prevb, gb)   -- XZX-63: a helper whose brake was released at engage
                s.helpers[#s.helpers + 1] = hr
            end
        end
        helpers_status(s)
        s.steam = s.boiler ~= nil
        for _, h in ipairs(s.helpers) do if h.boiler then s.steam = true end end
        if s.steam then
            read_boiler(s)
            s.cut_state = s.hold and (math.abs(s.cut - cfg("autopilot_cutoff_cruise", 0.8)) < 0.005 and "holding 80%" or "setting 80%") or "off"
        else
            s.cut_state = "no boiler"
        end
        -- later stop-and-reverse legs (map sends legs 2..n; this engage is leg 1)
        if type(args.legs) == "table" and #args.legs > 0 then
            if #args.legs > 7 then return false, "too many route legs" end
            s.follow = args.legs
            s.leg = 1
            s.legs_n = tonumber(args.legs_n) or (1 + #args.legs)
        end
        -- XZX-39: this train's old session (same lead, a helper of it, or the same consist) is replaced; the other
        -- trains' sessions are not touched. The old one closes its regulator only on locos the new one does not drive.
        local olds, seen = {}, {}
        local function add_old(o) if o and not seen[o] then seen[o] = true; olds[#olds + 1] = o end end
        add_old(session_for(s.id))
        for _, h in ipairs(s.helpers) do add_old(session_for(h.id)) end
        if #olds == 0 and count() >= cfg("autopilot_max_trains", 8) then
            return false, string.format("%d trains are already on autopilot (autopilot_max_trains)", count())
        end
        for _, o in ipairs(olds) do
            o.skip = { [key(s.id)] = true }
            for _, h in ipairs(s.helpers) do o.skip[key(h.id)] = true end
            stop(o, "replaced by a new autopilot on " .. tostring(s.id), "coast", "disengaged", true)
        end
        seq_n = seq_n + 1
        s.seq = seq_n
        add_session(s)
        -- XZX-45: now on autopilot, no longer just watched (by its lead, a helper, a replaced session or its head car)
        watches[key(s.id)] = nil
        for _, h in ipairs(s.helpers) do watches[key(h.id)] = nil end
        for _, o in ipairs(olds) do watches[key(o.id)] = nil end
        if s.disp and s.disp.head_car then
            for k, w in pairs(watches) do if w.head_car == s.disp.head_car then watches[k] = nil end end
        end
        s.v = math.abs(util.read_number(car, "VelocityMetersPerSecond") or 0)
        local msg = string.format("%s engaged: target %.1f m/s, regulator %.2f, brake %.2f, reverser %.2f", mode, target,
            s.reg_w, s.brake_w, s.rev0)
        if s.route and s.mode == "auto_stop" then msg = msg .. string.format(", %.0f m to stop", s.remaining / 100) end
        if s.route and s.mode == "cruise" then msg = msg .. string.format(", along a %.0f ft route", (s.route.total - s.along) / 30.48) end
        if s.curve and #s.curve.segs > 0 then
            msg = msg .. string.format(", slows for %d sharp curve%s%s", #s.curve.segs, #s.curve.segs == 1 and "" or "s", s.curve_on and "" or " (off)")
        end
        if s.disp then
            msg = msg .. string.format(", %d switch%s on the route (%s)", #s.disp.switches, #s.disp.switches == 1 and "" or "es",
                s.disp.line_ahead and "lined as the train approaches" or "not lined by the autopilot")
        end
        if s.steam then
            msg = msg .. string.format(", hold pressure %s", s.hold and "on" or "off")
            if s.psi then msg = msg .. string.format(" (boiler %.0f of %.0f psi)", s.psi, s.psi_max or 0) end
        end
        if #s.helpers > 0 then
            local parts = {}
            for _, h in ipairs(s.helpers) do parts[#parts + 1] = h.label .. (h.rel < 0 and " reversed" or "") .. string.format(" rev %.2f", h.rev0) end
            msg = msg .. string.format(", %d locos (MU: %s)", 1 + #s.helpers, table.concat(parts, ", "))
        end
        util.log("autopilot: " .. msg .. " loco " .. tostring(s.id))
        return true, msg
    end

    -- XZX-63: ---- air brakes still bleeding off after the autopilot's own release ---------------------------
    -- Since the Kinetic Update the air brakes act along the train with a delay: after the brake lever is released the
    -- lever readback (MyBrake.BrakeValue) can drift back toward the applied value while the train's air brakes bleed
    -- off (about 80 s on a 69-car train with 4 locos). The plain override check read that drift as a player moving the
    -- brake and let go ("manual override (brake)"). Now, after the autopilot itself lowered the brake on a loco, that
    -- loco is "releasing": a readback above what was written is not an override while it stays at or below the value
    -- before the release (+ eps) and does not rise again after it started to fall. It ends when the readback is back
    -- at the written value, or when the autopilot applies the brake again. A readback above the pre-release value, or
    -- one that rises again after falling, is a player applying the brake: manual override as before. So is a release
    -- that is still not done after a grace time that grows with the train length (and keeps going while the readback
    -- is still falling, up to a cap). While any loco of the train is releasing, the regulator stays closed and the
    -- status says "releasing brakes" with how far the release has gone and the seconds left of the grace time.
    local function consist_size(car)
        local seen, list, n = {}, { car }, 0
        local id0 = util.id_of(car)
        if id0 then seen[id0] = true end
        while #list > 0 and n < 250 do
            local cur = table.remove(list)
            n = n + 1
            for _, prop in ipairs({ "CoupledCarFront", "CoupledCarRear" }) do
                local other = util.child(cur, prop)
                if other and util.alive(other) then
                    local oid = util.id_of(other)
                    if oid and not seen[oid] then
                        seen[oid] = true
                        list[#list + 1] = other
                    end
                end
            end
        end
        return math.max(1, n)
    end
    local function release_grace(s)
        if s.cars_n == nil then
            local ok, n = pcall(consist_size, s.car)
            s.cars_n = ok and n or 1
        end
        local g = cfg("autopilot_brake_release_base_s", 10) + cfg("autopilot_brake_release_per_car_s", 1.5) * s.cars_n
        return math.min(g, cfg("autopilot_brake_release_max_s", 240)), s.cars_n
    end
    -- the autopilot wrote 'got' on loco L, whose brake read 'prev' before (prev = L.brake_w)
    function note_brake_write(s, L, prev, got)
        if cfg("autopilot_brake_release_wait", true) == false then L.brel = nil; return end
        if prev == nil or got == nil then return end
        if got < prev - 0.005 then
            -- the release may go in steps, and the readback can match each step before drifting back: measure from
            -- the highest brake since the last settled point (L.bpeak), not just from the previous step
            local from = math.max(prev, L.bpeak or 0)
            if L.brel and L.brel.from > from then from = L.brel.from end
            local grace, n = release_grace(s)
            if L.brel then
                L.brel.from = from
            else
                L.brel = { from = from, low = from, t = 0, grace = grace, cars = n, fell = false, since_fall = 0 }
            end
            L.bpeak = from
        elseif got > prev + 0.005 then
            L.brel = nil   -- the autopilot applied the brake again
            L.bpeak = got
        end
    end
    -- Checks one loco's brake readback. Returns nil (fine), "releasing", or "override".
    local function brake_check(L, brake, eps, dt)
        if brake == nil or L.brake_w == nil then return nil end
        local d = brake - L.brake_w
        local r = L.brel
        if math.abs(d) <= eps then
            if r then
                -- back where the autopilot left it: released, once it has stayed there for a moment (a drift back
                -- can come a little later, between two release steps)
                r.settled = (r.settled or 0) + dt
                r.pending = false
                if r.settled >= cfg("autopilot_brake_release_settle_s", 3) then
                    L.brel = nil
                    L.bpeak = brake
                end
            else
                L.bpeak = brake
            end
            return nil
        end
        if r then r.settled = 0 end
        if not r or d < 0 then
            -- not our own release bleeding off (or the brake moved below what was written)
            return "override"
        end
        r.t = r.t + dt
        r.since_fall = r.since_fall + dt
        if brake > r.from + eps then return "override" end            -- applied harder than before the release
        if r.fell and brake > r.low + eps then return "override" end  -- rising again after it started to fall
        if brake < r.low - 0.0005 then   -- any fall counts (a slow bleed moves little per tick)
            r.low = brake
            r.since_fall = 0
            r.fell = true   -- it is coming down (from the pre-release value or from where it drifted back to)
        end
        if r.t > r.grace then
            local falling = r.fell and r.since_fall < cfg("autopilot_brake_release_stall_s", 5)
            if not (falling and r.t < cfg("autopilot_brake_release_max_s", 240)) then return "override" end
        end
        r.pending = true
        return "releasing"
    end
    -- status fields while releasing (worst loco of the train)
    local function release_status(s)
        s.rel_pct, s.rel_left, s.rel_cars = nil, nil, nil
        if not s.active then return false end
        local any, pct, left, cars = false, nil, nil, nil
        local function one(L)
            local r = L.brel
            -- only while the readback is still away from the written value (not during the settle time after it)
            if not r or not r.pending then return end
            any = true
            local span = r.from - (L.brake_w or 0)
            local p = span > 0.001 and clamp((r.from - r.low) / span, 0, 1) or 0
            if pct == nil or p < pct then pct = p end
            local l = math.max(0, r.grace - r.t)
            if left == nil or l > left then left = l end
            cars = r.cars
        end
        one(s)
        for _, h in ipairs(s.helpers or {}) do one(h) end
        if not any then return false end
        s.rel_pct, s.rel_left, s.rel_cars = math.floor(pct * 100 + 0.5), math.floor(left + 0.5), cars
        return true
    end

    -- ---- control loop ---------------------------------------------------------------------------------
    -- The lead's lever and then the same value on every helper. ok, readback (lead) or false, why.
    local function write_all(s, which, value)
        local name = which == "reg" and "regulator" or "brake"
        local prev = s[which .. "_w"]
        local ok, got = set_control(s, which, value)
        if not ok then return false, name .. " setter did not stick" end
        s[which .. "_w"] = got
        if which == "brake" then note_brake_write(s, s, prev, got) end   -- XZX-63
        for _, h in ipairs(s.helpers or {}) do
            local prevh = h[which .. "_w"]
            local okh, goth = set_control(h, which, value)
            if not okh then return false, name .. " setter did not stick on helper loco " .. h.label end
            h[which .. "_w"] = goth
            if which == "brake" then note_brake_write(s, h, prevh, goth) end   -- XZX-63
        end
        return true, got
    end

    -- XZX-37: helpers: drop the gone / uncoupled ones, then override and wheel slip. Returns slip, or nil after stop(s, ).
    local function check_helpers(s, eps)
        local slip = false
        local hs = s.helpers
        if not hs or #hs == 0 then return false end
        local changed = false
        for i = #hs, 1, -1 do
            local h = hs[i]
            local gone = not util.alive(h.car)
            local apart = (not gone) and mu and mu.linked and not mu.linked(s.id, h.id)
            if gone or apart then
                util.log("autopilot: helper loco " .. h.label .. (gone and " is gone" or " is no longer coupled (or MU sync is off)") .. ", dropped")
                table.remove(hs, i)
                changed = true
            end
        end
        if changed then helpers_status(s) end
        for _, h in ipairs(hs) do
            local reg, brake, rev = read_reg(h), read_brake(h), read_rev(h)
            if reg and h.reg_w and math.abs(reg - h.reg_w) > eps then stop(s, "manual override (regulator on helper loco " .. h.label .. ")", "none", "disengaged"); return nil end
            if brake and h.brake_w and math.abs(brake - h.brake_w) > eps then
                -- XZX-63: air brakes still bleeding off after the autopilot's own release are not an override
                local bc = brake_check(h, brake, eps, s.dt or 0.2)
                if bc == "override" then stop(s, "manual override (brake on helper loco " .. h.label .. ")", "none", "disengaged"); return nil end
                if bc == "releasing" then s.releasing = true end
            elseif h.brel and brake then
                brake_check(h, brake, eps, s.dt or 0.2)   -- back at the written value: release done
            end
            if rev and h.rev_w and math.abs(rev - h.rev_w) > 0.1 then stop(s, "manual override (reverser on helper loco " .. h.label .. ")", "none", "disengaged"); return nil end
            if util.read_bool_opt(h.car, "bWheelSlip") == true then slip = true end
        end
        return slip
    end
    local function speed_target(s)
        local top = s.target_ms
        if s.curve_cap and s.curve_cap < top then top = s.curve_cap end   -- XZX-48
        if s.rem_eff == nil then return top end   -- XZX-45: destination (auto-stop) or hold point, the nearer
        local rem_m = (s.rem_eff - s.tol * 0.5) / 100
        local creep = cfg("autopilot_creep_ms", 0.9)
        -- downhill over the braking stretch makes braking weaker: a_eff = decel - g * sin(down grade)
        local a = s.decel
        if s.grade_down and s.grade_down > 0 then a = a - G * s.grade_down end
        a = math.max(a, cfg("autopilot_min_decel_ms2", 0.03))
        s.a_eff = a
        local allow = math.sqrt(math.max(0, 2 * a * math.max(0, rem_m)) + creep * creep)
        return math.min(top, allow)
    end

    -- XZX-48: the curve cap for this tick (s.curve_cap / curve_state / curve_limit; nil while it does not bind)
    local function curve_tick(s)
        s.curve_cap, s.curve_state, s.curve_limit = nil, nil, nil
        if not curve or s.curve_on == false then return end
        local cp = curve.params()
        local a = s.decel or cfg("autopilot_decel_ms2", 0.15)
        if s.grade_down and s.grade_down > 0 then a = a - G * s.grade_down end
        a = math.max(a, cfg("autopilot_min_decel_ms2", 0.03))
        local v = s.v or 0
        local cap, st, sv
        if s.route then
            if not s.curve then return end
            local L = s.along or 0
            cap, st, sv = curve.cap(s.curve.segs, L + s.curve.lo, L + s.curve.hi, 1, v, a, cp)
        elseif s.ahead then
            local A = s.ahead
            local x, y = util.actor_pos(s.car)
            if x == nil then return end
            local along, lat, seg = project(A.r, x, y, A.seg - 3, A.seg + 40, A.along)
            if along == nil or lat > cfg("autopilot_curve_off_cm", 800) then
                A.off = A.off + 1
                if A.off >= 3 then
                    s.ahead = nil
                    util.log("autopilot: left the curve profile (the map sends a new one) loco " .. tostring(s.id))
                end
                return
            end
            A.off, A.seg, A.along = 0, seg, along
            local d = along - A.ref
            if math.abs(d) > 50 then A.dir, A.ref = (d > 0 and 1 or -1), along end
            if not A.dir then return end
            cap, st, sv = curve.cap(A.segs, along + A.lo, along + A.hi, A.dir, v, a, cp)
        else
            return
        end
        if cap and cap < s.target_ms - 0.05 then s.curve_cap, s.curve_state, s.curve_limit = cap, st, sv end
    end

    -- After a full stop at a stop-and-reverse waypoint: load the next leg, flip the reverser (and MU
    -- helpers, remembering rev_w), swap dispatch claims, and keep driving.
    local function begin_next_leg(s)
        local nxt = s.follow and s.follow[s.leg]
        if type(nxt) ~= "table" then return false, "missing the next route leg" end
        s.phase = "reversing"
        local r, why = make_route(nxt.points)
        if not r then return false, why end
        local x, y = util.actor_pos(s.car)
        if x == nil then return false, "loco position not readable" end
        local along, lat, seg = project(r, x, y, 1, r.n - 1)
        if lat > cfg("autopilot_off_route_cm", 1500) then
            return false, string.format("the loco is %.0f m from the next leg; trace the route again", lat / 100)
        end
        r.stop_at = clamp(tonumber(nxt.stop_cm) or r.total, 0, r.total)
        if dispatch then pcall(dispatch.release, key(s.id)) end
        s.route, s.seg, s.along = r, seg, along
        s.tol = clamp(tonumber(nxt.tol_cm) or s.tol or cfg("autopilot_stop_tolerance_cm", 300), 50, 3000)
        s.remaining = r.stop_at - along
        s.best_remaining = s.remaining
        s.stopping, s.stop_kind, s.retries, s.held = false, nil, 0, false
        s.off_n, s.away_n = 0, 0
        s.hold_head, s.hold_why, s.hold_for = nil, nil, nil
        if dispatch then
            local d, why2 = dispatch.parse(nxt)
            if why2 then return false, "route: " .. why2 end
            if d and d.loop_err then return false, "route: " .. d.loop_err end
            if d then
                if nxt.head_cm == nil then d.head_off = math.max(0, r.total - r.stop_at) end
                s.disp = d
            else
                s.disp = nil
            end
        end
        if curve and nxt.curve ~= nil then
            local segs, why3 = curve.parse(nxt.curve)
            if not segs then return false, "route: " .. why3 end
            local head = tonumber(nxt.head_cm) or 0
            local train = tonumber(nxt.train_cm) or head
            local half = cfg("autopilot_car_half_m", 7) * 100
            s.curve = { segs = segs, lo = head - train - half, hi = head + half }
        else
            s.curve = nil
        end
        local want, whyd = route_rev_dir(s.car, r, along, seg)
        if not want then return false, whyd end
        local mag = math.abs(s.rev_w or s.rev0 or 1)
        if mag < cfg("autopilot_min_reverser", 0.1) then
            mag = (s.hold and s.boiler) and cfg("autopilot_cutoff_cruise", 0.8) or 1.0
        end
        local okw, whyw = write_lead_rev(s, want * mag)
        if not okw then return false, whyw end
        s.dir = want
        s.cut_set = mag
        s.cut = mag
        for _, h in ipairs(s.helpers or {}) do
            local hw = want * mag * (h.rel or 1)
            local okh, goth = set_control(h, "rev", hw)
            local nh = read_rev(h)
            if nh ~= nil then h.rev_w = nh elseif okh then h.rev_w = goth or hw end
            if not okh then return false, "could not set the reverser on helper loco " .. tostring(h.label) end
        end
        s.leg = s.leg + 1
        s.phase = "accelerating"
        util.log(string.format("autopilot: reversed at waypoint, driving leg %d of %d loco %s", s.leg, s.legs_n, tostring(s.id)))
        return true
    end

    local function step(s, dt)
        if not util.alive(s.car) then stop(s, "loco no longer exists", "none", "disengaged", false); return end
        local v_raw = util.read_number(s.car, "VelocityMetersPerSecond")
        local reg, brake, rev = read_reg(s), read_brake(s), read_rev(s)
        local v = math.abs(v_raw or 0)
        local v_prev = s.v or v
        s.v = v
        s.acc_last = dt > 0 and (v - v_prev) / dt or 0

        -- manual override: a lever is not where the autopilot left it
        local eps = cfg("autopilot_override_eps", 0.06)
        if reg and s.reg_w and math.abs(reg - s.reg_w) > eps then stop(s, "manual override (regulator)", "none", "disengaged"); return end
        s.dt = dt
        s.releasing = false
        if brake and s.brake_w and math.abs(brake - s.brake_w) > eps then
            -- XZX-63: air brakes still bleeding off after the autopilot's own release are not an override
            local bc = brake_check(s, brake, eps, dt)
            if bc == "override" then stop(s, "manual override (brake)", "none", "disengaged"); return end
            if bc == "releasing" then s.releasing = true end
        elseif s.brel and brake then
            brake_check(s, brake, eps, dt)   -- back at the written value: release done
        end
        if rev and s.rev_w and math.abs(rev - s.rev_w) > 0.1 then stop(s, "manual override (reverser)", "none", "disengaged"); return end
        local helper_slip = check_helpers(s, eps)
        if helper_slip == nil then return end
        s.helper_slip = helper_slip

        -- derailed: a car on the rails is never tilted this far (the steepest grades are a few degrees)
        -- (measured against the attitude at engage, so a model with an odd root rotation cannot trip it)
        local pitch, roll = tilt(s.car)
        local max_tilt = cfg("autopilot_derail_tilt_deg", 20)
        local function off(a, a0)
            if a == nil or a0 == nil then return 0 end
            local d = (a - a0) % 360
            if d > 180 then d = 360 - d end
            return d
        end
        if off(roll, s.roll0) > max_tilt or off(pitch, s.pitch0) > max_tilt then
            stop(s, string.format("derailed? the loco is tilted (pitch %.0f, roll %.0f degrees)", pitch or 0, roll or 0), "safe", "disengaged", false)
            return
        end

        -- XZX-44: cutoff pressure hold (uses the previous tick's need for pull)
        manage_cutoff(s, dt)

        -- route progress (auto-stop; XZX-45: also cruise along a route)
        s.rem_eff = nil
        s.curve_cap, s.curve_state, s.curve_limit = nil, nil, nil   -- XZX-48 (set again by curve_tick)
        if s.route then
            local x, y = util.actor_pos(s.car)
            if x == nil then stop(s, "loco position not readable", "safe", "disengaged", false); return end
            local r = s.route
            -- Expect progress along the route, not a drop in straight-line distance to the stop. The route is
            -- traced in the direction of travel, so a correct reverser increases `along` even while a loop, wye
            -- or switchback carries the train farther from the destination and then back over the same rails.
            local along, lat, seg
            if s.along ~= nil then
                local step_cm = v * dt * 100
                along, lat, seg = project(r, x, y, s.seg - 3, s.seg + 40, s.along, s.along + step_cm, step_cm + 500)
            else
                along, lat, seg = project(r, x, y, s.seg - 3, s.seg + 40, s.along)
            end
            if along == nil then stop(s, "lost the route", "safe", "disengaged", false); return end
            -- XZX-45: cruise past the end of its route: dead-reckon on (the track beyond is not known) until the
            -- whole train has passed the end, then drop the route (and its claims) and simply cruise on
            local beyond = s.mode == "cruise" and s.along ~= nil and s.along >= r.total - 50
            if beyond then
                along, lat, seg = s.along + v * dt * 100, 0, r.n - 1
                local back = along + (s.disp and (s.disp.head_off - s.disp.train) or 0) - cfg("autopilot_car_half_m", 7) * 100
                if back > r.total + 1000 then
                    util.log("autopilot: the whole train has passed the end of its route, cruising on without it loco " .. tostring(s.id))
                    s.route, s.disp, s.hold_head, s.hold_why, s.hold_for, s.held = nil, nil, nil, nil, nil, false
                    s.curve = nil   -- XZX-48: the route's curves go with it (an open map sends the track ahead)
                    if dispatch then pcall(dispatch.release, key(s.id)) end
                    s.stopping = false
                    s.rem_eff = nil
                    goto after_route
                end
            end
            if lat > cfg("autopilot_off_route_cm", 1500) then
                s.off_n = s.off_n + 1
                if s.off_n >= 5 then stop(s, string.format("off the route (%.0f m away)", lat / 100), "safe", "disengaged", false); return end
            else
                s.off_n = 0
                s.seg, s.along = seg, along
            end
            local auto = s.mode == "auto_stop"
            if auto then
                -- Along the route, not straight-line. Growing from the best seen means this pass is being
                -- driven backward (wrong reverser, or against the route). A turnaround that is part of the
                -- route does not do that: `along` keeps increasing as the train follows it.
                s.remaining = r.stop_at - s.along
                if s.remaining < s.best_remaining then s.best_remaining = s.remaining end
                if s.remaining > s.best_remaining + cfg("autopilot_away_cm", 1000) then
                    stop(s, "moving away from the destination (check the reverser and the route direction)", "safe", "disengaged", false)
                    return
                end
            end
            -- down grade over the next ~300 m (or to the stop): positive = downhill, as a fraction
            local ahead = math.min(r.stop_at, s.along + 30000)
            local run = ahead - s.along
            s.grade_down = run > 500 and math.max(0, (z_at(r, s.along, s.seg) - z_at(r, ahead, s.seg)) / run) or 0
            -- XZX-45: the dispatcher's hold point (switch that cannot be lined yet, or shared track another train has)
            local rem_dest = auto and s.remaining or nil
            local rem_hold = (s.hold_head and s.disp) and (s.hold_head - s.disp.head_off - s.along) or nil
            local holding = rem_hold ~= nil and (rem_dest == nil or rem_hold < rem_dest)
            local rem = holding and rem_hold or rem_dest
            local kind = holding and "hold" or "dest"
            if s.held and not holding then
                -- the hold is gone: wait a moment (no bounce), then drive on (brake off and regulator up, rate-limited)
                s.resume_t = (s.resume_t or 0) + dt
                if s.resume_t < cfg("autopilot_resume_delay_s", 2) and s.v < 0.3 then
                    s.phase = "holding"
                    return
                end
                s.held, s.resume_t, s.stopping = false, 0, false
                s.phase = "accelerating"
                util.log("autopilot: hold cleared, driving on loco " .. tostring(s.id))
            elseif holding then
                s.resume_t = 0
            end
            if s.stopping and s.stop_kind ~= kind then s.stopping = false end
            s.rem_eff = rem
            if s.held and holding then
                -- standing at the hold point: regulator closed, brake on, reverser left as is
                s.need_pull = false
                s.phase = "holding"
                s.reg_cmd, s.brake_cmd = 0, 1
                if (s.reg_w or 0) > 0.005 then
                    local ok, why = write_all(s, "reg", 0)
                    if not ok then stop(s, why, "safe", "disengaged", false); return end
                end
                release_status(s)   -- XZX-63
                if (s.brake_w or 0) < 0.99 then
                    local ok, why = write_all(s, "brake", 1)
                    if not ok then stop(s, why, "safe", "disengaged", false); return end
                end
                return
            end
            if rem ~= nil then
                -- stopping: from the point where the stop distance (brake build-up lead + braking at the planned rate)
                -- reaches the mark, brake in closed loop on the deceleration still needed to stop at the mark
                local a_full = math.max(cfg("autopilot_min_decel_ms2", 0.03), s.decel / 0.7)
                local need = (v * cfg("autopilot_brake_lead_s", 2) + v * v / (2 * a_full)) * 100
                if not s.stopping and rem <= math.max(s.tol * 0.3, math.min(need, 10000)) then
                    s.stopping = true
                    s.stop_kind = kind
                end
                if s.stopping then
                    s.need_pull = false
                    s.phase = holding and "holding" or "braking"
                    if s.reg_w and s.reg_w > 0.005 then
                        local ok, why = write_all(s, "reg", 0)
                        if not ok then stop(s, why, "safe", "disengaged", false); return end
                    end
                    s.reg_cmd = 0
                    local rem_m = rem / 100
                    local want
                    if rem <= s.tol * 0.3 then
                        want = 1
                    else
                        local a_req = v * v / (2 * rem_m) + G * (s.grade_down or 0)
                        want = clamp(a_req / a_full * 1.1, 0, 1)
                    end
                    -- slowed down too early (braking was stronger than planned): back to creeping toward the mark
                    if v < cfg("autopilot_creep_ms", 0.9) * 0.7 and rem > s.tol and want < 0.3 then
                        s.stopping = false
                        s.stop_n = (s.stop_n or 0) + 1
                        return
                    end
                    local b = s.brake_cmd or 0
                    if want > b then b = math.min(want, b + 0.6 * dt) else b = math.max(want, b - 0.3 * dt) end
                    if v < cfg("autopilot_stopped_ms", 0.15) then b = 1 end
                    -- learn the brake from the stop as well (what full brake does on the level, planned at 70%)
                    if (s.brake_cmd or 0) >= 0.3 and v > 0.5 and dt > 0 then
                        local d = (-s.acc_last + G * (s.grade_down or 0)) / s.brake_cmd
                        if d > 0 then
                            s.decel = clamp(0.9 * s.decel + 0.1 * d * 0.7, cfg("autopilot_min_decel_ms2", 0.03), s.decel_max)
                        end
                    end
                    if math.abs(b - (s.brake_w or 0)) >= 0.01 then
                        local ok, why = write_all(s, "brake", b)
                        if not ok then stop(s, why, "safe", "disengaged", false); return end
                    end
                    s.brake_cmd = b
                    if v < cfg("autopilot_stopped_ms", 0.15) then
                        if holding then
                            -- XZX-45: stopped for the hold: stand here until it clears (never creeps on by itself)
                            s.held = true
                            s.phase = "holding"
                            util.log(string.format("autopilot: holding %.0f ft short of the hold point (%s) loco %s", math.max(0, rem) / 30.48,
                                tostring(s.hold_why), tostring(s.id)))
                            return
                        end
                        local over = -rem
                        if -over > s.tol and (s.retries or 0) < 3 then
                            -- stopped short of the zone: let the brake off and creep up again
                            s.retries = (s.retries or 0) + 1
                            s.stopping = false
                            util.log(string.format("autopilot: stopped %.1f m short, creeping on (try %d)", -over / 100, s.retries))
                            return
                        end
                        local why = "at the destination"
                        if over > s.tol then why = string.format("stopped %.0f m past the destination", over / 100) end
                        if -over > s.tol then why = string.format("stopped %.0f m short of the destination", -over / 100) end
                        if s.follow and s.leg and s.legs_n and s.leg < s.legs_n then
                            local okn, whyn = begin_next_leg(s)
                            if not okn then stop(s, whyn or "could not reverse for the next leg", "safe", "disengaged", false) end
                            return
                        end
                        stop(s, why, "arrived", "arrived", true)
                    end
                    return
                end
            end
        end

        ::after_route::
        curve_tick(s)   -- XZX-48
        local target = speed_target(s)
        s.v_target = target
        local err = target - v
        local band = cfg("autopilot_band_ms", 0.25)
        local reg_cmd, brake_cmd = s.reg_cmd or 0, s.brake_cmd or 0

        -- learn the real braking (only ever lowers the estimate below the configured one, or recovers up to it)
        if s.route and brake_cmd >= 0.5 and reg_cmd <= 0.01 and v > 0.5 and dt > 0 then
            -- what full brake would do on the level, from what this much brake did; plan with 70% of it
            local d = ((v_prev - v) / dt + G * (s.grade_down or 0)) / brake_cmd
            if d > 0 then
                s.decel = clamp(0.85 * s.decel + 0.15 * d * 0.7, cfg("autopilot_min_decel_ms2", 0.03), s.decel_max)
            end
        end

        -- smoothed acceleration (m/s^2), the damping term
        local acc = dt > 0 and (v - v_prev) / dt or 0
        s.acc = s.acc and (0.6 * s.acc + 0.4 * acc) or acc

        local slip = util.read_bool_opt(s.car, "bWheelSlip") == true or s.helper_slip == true
        if slip then
            -- trim the regulator straight away, then come back gently after the slip clears
            reg_cmd = math.max(0, reg_cmd * cfg("autopilot_slip_cut", 0.6))
            s.reg_cap = math.max(0.05, reg_cmd)
            s.slip_t = cfg("autopilot_slip_hold_s", 1.5)
            s.phase = "slip"
        elseif brake_cmd > 0.005 then
            -- brake mode: graduated brake, more when too fast or speeding up, less when too slow or slowing down
            local rate = -0.1 * err + 0.3 * s.acc
            local rel = cfg("autopilot_brake_release_per_s", 0.5)
            if v > 0.5 then rel = math.min(rel, 0.25) end
            local up = cfg("autopilot_brake_up_per_s", 0.15) * clamp(-err, 0.5, 3)
            brake_cmd = clamp(brake_cmd + clamp(rate, -rel, up) * dt, 0, cfg("autopilot_max_brake", 1))
            if err > band and v < 0.5 then brake_cmd = math.max(0, brake_cmd - rel * dt) end
            s.phase = brake_cmd > 0.005 and "braking" or "accelerating"
        else
            if s.slip_t > 0 then s.slip_t = s.slip_t - dt end
            local up = cfg("autopilot_reg_up_per_s", 0.12)
            if s.reg_cap < 1 then
                if s.slip_t <= 0 then s.reg_cap = math.min(1, s.reg_cap + cfg("autopilot_slip_recover_per_s", 0.03) * dt) end
                up = math.min(up, 0.04)
            end
            if err > band then
                reg_cmd = math.min(s.reg_cap, reg_cmd + up * dt * clamp(err / 1.5, 0.3, 1))
                s.phase = s.slip_t > 0 and "slip" or "accelerating"
            elseif err < -band then
                local over = -err
                if reg_cmd > 0.005 then
                    reg_cmd = math.max(0, reg_cmd - cfg("autopilot_reg_down_per_s", 0.35) * dt * clamp(over, 0.3, 1.5))
                elseif over > band * 1.6 or (s.acc > 0.02 and over > band) then
                    -- regulator shut and still too fast (downhill, or the stopping curve): start braking
                    brake_cmd = cfg("autopilot_brake_up_per_s", 0.15) * clamp(over, 0.5, 3) * dt
                end
                s.phase = brake_cmd > 0.005 and "braking" or "cruising"
            else
                -- in the band: slow trim with damping
                reg_cmd = clamp(reg_cmd + (0.03 * err - 0.05 * s.acc) * dt, 0, s.reg_cap)
                s.phase = "cruising"
            end
        end
        if brake_cmd > 0.005 and reg_cmd > 0.005 then reg_cmd = 0 end

        -- XZX-63: air brakes still bleeding off after the autopilot's own release: keep the regulator closed (opening
        -- it against brakes that are still on only spins the wheels), and do not count the time as stuck
        if release_status(s) then
            reg_cmd = 0
            s.need_pull = false
            s.stuck_t = 0
            if s.phase ~= "holding" then s.phase = "releasing brakes" end
        end

        -- stuck: wide open and not moving for autopilot_stuck_s
        if reg_cmd >= 0.9 and v < 0.1 then s.stuck_t = s.stuck_t + dt else s.stuck_t = 0 end
        if s.stuck_t >= cfg("autopilot_stuck_s", 20) then
            local why = "not moving with the regulator open"
            if s.pfrac and s.pfrac < cfg("autopilot_pressure_low", 0.80) then why = why .. string.format(" (boiler pressure low: %.0f of %.0f psi)", s.psi or 0, s.psi_max or 0) end
            stop(s, why, "safe", "disengaged", false); return
        end
        -- XZX-44: more pull wanted (below the target, or the regulator near full) lets the cutoff back out next tick
        -- XZX-44b: more pull needed = below the target speed AND the regulator near full (brake off)
        s.need_pull = brake_cmd <= 0.005 and err > band and reg_cmd >= cfg("autopilot_pull_reg", 0.85)

        s.reg_cmd, s.brake_cmd = reg_cmd, brake_cmd
        if math.abs(reg_cmd - (s.reg_w or 0)) >= 0.01 or (reg_cmd == 0 and (s.reg_w or 0) > 0.005) then
            local ok, why = write_all(s, "reg", reg_cmd)
            if not ok then stop(s, why, "safe", "disengaged", false); return end
        end
        if math.abs(brake_cmd - (s.brake_w or 0)) >= 0.01 or (brake_cmd == 0 and (s.brake_w or 0) > 0.005) then
            local ok, why = write_all(s, "brake", brake_cmd)
            if not ok then stop(s, why, "safe", "disengaged", false); return end
        end
    end

    -- XZX-45: ---- approach-time lining and shared-track priority (dispatch.lua) -----------------------------
    -- commands.lua hands over the "switch" command's verified setter (host only); nothing is thrown without it.
    function M.set_switcher(fn) switcher = fn end

    -- XZX-47: the locos autofire looks after: every engaged train's lead and MU helpers ({id, car}).
    function M.set_autofire(af) autofire_mod = af end
    function M.fire_units()
        local out = {}
        for _, s in ipairs(each()) do
            if s.active and util.alive(s.car) then
                out[#out + 1] = { id = s.id, car = s.car }
                for _, h in ipairs(s.helpers or {}) do
                    if util.alive(h.car) then out[#out + 1] = { id = h.id, car = h.car } end
                end
            end
        end
        return out
    end
    -- refreshes s.fire (the train's worst autofire status) for status_of; cheap (no UE calls)
    local function fire_status(s)
        if not autofire_mod then s.fire = nil return end
        local ids = { s.id }
        for _, h in ipairs(s.helpers or {}) do ids[#ids + 1] = h.id end
        local ok, w = pcall(autofire_mod.worst, ids)
        s.fire = ok and w or nil
    end
    -- The export hands over the car positions it already read ({id, x, y, v}) while a route needs them.
    function M.wants_cars()
        if not dispatch then return false end
        if next(watches) ~= nil then return true end
        for _, s in ipairs(each()) do if s.disp then return true end end
        return false
    end
    local function seg_dist(px, py, ax, ay, bx, by)
        local dx, dy = bx - ax, by - ay
        local L2 = dx * dx + dy * dy
        local t = 0
        if L2 > 0 then t = clamp(((px - ax) * dx + (py - ay) * dy) / L2, 0, 1) end
        local qx, qy = ax + dx * t, ay + dy * t
        return math.sqrt((px - qx) ^ 2 + (py - qy) ^ 2)
    end
    -- Any car within autopilot_switch_clear_m of the switch footprint (toe to each leg end), widened by how far
    -- the car can have moved since the export read it (speed x 1.5 s).
    local function occupied(sw)
        local fp = sw.fp
        if not fp or #fp == 0 then return false end
        local clear = cfg("autopilot_switch_clear_m", 10) * 100
        for _, c in ipairs(cars_now) do
            local r = clear + math.abs(c.v or 0) * 150
            local hit = false
            if #fp == 1 then
                hit = math.sqrt((c.x - fp[1][1]) ^ 2 + (c.y - fp[1][2]) ^ 2) < r
            else
                for k = 2, #fp do
                    if seg_dist(c.x, c.y, fp[1][1], fp[1][2], fp[k][1], fp[k][2]) < r then hit = true; break end
                end
            end
            if hit then return true, "car " .. tostring(c.id) end
        end
        return false
    end
    local function car_by_id()
        local m = {}
        for _, c in ipairs(cars_now) do m[c.id] = c end
        return m
    end
    -- a watched route: { key, r, disp, head_car, seq, head, seg, v, still_since, miss, off, parked }
    local function watch_head(w, c)
        local from, to = 1, w.r.n - 1
        if w.seg then from, to = w.seg - 5, w.seg + 60 end
        local along, lat, seg = project(w.r, c.x, c.y, from, to, w.head)
        if along ~= nil and lat > cfg("autopilot_off_route_cm", 1500) and w.seg then
            along, lat, seg = project(w.r, c.x, c.y, 1, w.r.n - 1, w.head)
        end
        return along, lat, seg
    end
    function M.on_cars(list)
        cars_now = type(list) == "table" and list or {}
        if next(watches) == nil then return end
        local by = car_by_id()
        for k, w in pairs(watches) do
            local c = by[w.head_car]
            if not c then
                w.miss = (w.miss or 0) + 1
                if w.miss >= 10 then watches[k] = nil; util.log("dispatch: stopped watching " .. k .. " (its cars are gone)") end
            else
                w.miss = 0
                local along, lat, seg = watch_head(w, c)
                if along == nil or lat > cfg("autopilot_off_route_cm", 1500) * 2 then
                    w.off = (w.off or 0) + 1
                    if w.off >= 5 then watches[k] = nil; util.log("dispatch: stopped watching " .. k .. " (the train left its route)") end
                else
                    w.off = 0
                    w.head, w.seg = along, seg
                    w.v = math.abs(c.v or 0)
                    if w.v < 0.2 then w.still_since = w.still_since or clock else w.still_since = nil end
                    -- the whole train has passed the end of its route: nothing left to watch
                    if w.head - w.disp.train - cfg("autopilot_car_half_m", 7) * 100 > w.r.total then
                        watches[k] = nil
                        util.log("dispatch: " .. k .. " has passed the end of its route, no longer watched")
                    end
                end
            end
        end
    end
    -- A train whose autopilot ended is still standing on its route: watch it (claims only while it is on shared
    -- track, so its reservation is released at once).
    function to_watch(s)
        if not dispatch or not s.disp or not s.route or not s.disp.head_car then return end
        local d = s.disp
        watches[key(s.id)] = { key = key(s.id), r = s.route, disp = d, head_car = d.head_car, seq = s.seq or 0,
            head = (s.along or 0) + d.head_off, seg = s.seg, v = s.v or 0, parked = true, still_since = clock }
    end
    function watch_command(args)
        if not dispatch then return false, "dispatch not loaded" end
        local k = key(args.id)
        if k == "" then return false, "no id" end
        if session_for(args.id) then return true, "that train is on autopilot (its route is already known)" end
        local r, why = make_route(args.points)
        if not r then return false, why end
        local d, why2 = dispatch.parse(args)
        if why2 then return false, "route: " .. why2 end
        if not d or #d.pieces == 0 then return false, "no track pieces on the route" end
        d.head_car = d.head_car or k
        d.line_ahead = false
        r.stop_at = r.total
        seq_n = seq_n + 1
        -- position from the next export's car positions (until then the priority waits for it: io.pending)
        local w = { key = k, r = r, disp = d, head_car = d.head_car, seq = seq_n, head = nil, v = 0 }
        local c = car_by_id()[d.head_car]
        if c then
            local along, lat, seg = watch_head(w, c)
            if along then w.head, w.seg = along, seg end
            w.v = math.abs(c.v or 0)
        end
        watches[k] = w
        return true, string.format("watching the route of %s (%d track pieces, not on autopilot: it is never held)", k, #d.pieces)
    end
    local function trains_view()
        local list = {}
        for _, s in ipairs(each()) do
            if s.disp and s.along then
                list[#list + 1] = { key = key(s.id), label = tostring(s.id), seq = s.seq or 0, head = s.along + s.disp.head_off,
                    v = s.v or 0, decel = s.a_eff or s.decel, disp = s.disp, s = s }
            end
        end
        local pending = false
        for k, w in pairs(watches) do
            if not w.head and not sessions[k] then pending = true end
            if w.head and not sessions[k] then
                list[#list + 1] = { key = k, label = k, seq = w.seq or 0, head = w.head, v = w.v or 0, disp = w.disp, manual = true,
                    parked = w.parked, idle_s = w.still_since and (clock - w.still_since) or 0 }
            end
        end
        table.sort(list, function(a, b) return a.seq < b.seq end)
        return list, pending
    end
    local dispatch_io = {
        read_state = function(id)
            if export and export.switch_state then
                local ok, v = pcall(export.switch_state, id)
                if ok then return v end
            end
            return nil
        end,
        set_state = function(id, state)
            if not switcher then return false, "no switch setter (not host?)" end
            local ok, a, b = pcall(switcher, id, state)
            if not ok then return false, tostring(a) end
            return a, b
        end,
        occupied = occupied,
        log = function(m) util.log(m) end,
        event = function(ok, msg) pcall(ipc.ack, export.boot_id(), 0, "dispatch", ok, msg) end,
        now = 0,
    }
    local function dispatch_step()
        if not dispatch then return end
        local list, pending = trains_view()
        local any = false
        for _, t in ipairs(list) do if not t.manual then any = true; break end end
        for _, s in ipairs(each()) do s.hold_head, s.hold_why, s.hold_for = nil, nil, nil end
        if not any then return end
        dispatch_io.now = clock
        dispatch_io.pending = pending
        dispatch.tick(list, dispatch_io)
        for _, t in ipairs(list) do
            if t.s then t.s.hold_head, t.s.hold_why, t.s.hold_for = t.hold, t.hold_why, t.hold_for end
        end
    end
    function M.dispatch_omap()
        if not dispatch then return nil end
        local ws = {}
        for k, w in pairs(watches) do ws[#ws + 1] = util.omap({ { "id", k }, { "sig", w.disp.sig }, { "parked", w.parked == true } }) end
        table.sort(ws, function(a, b) return tostring(a.kvs[1][2]) < tostring(b.kvs[1][2]) end)
        return dispatch.omap({ { "watches", util.arr(ws) } })
    end
    function M.watch_count() local n = 0; for _ in pairs(watches) do n = n + 1 end; return n end

    -- dt in seconds since the last tick. Returns true when the session ended this tick (export right away).
    -- XZX-39: every engaged train, each in its own pcall (an error on one train stops only that one).
    function M.tick(dt)
        if #order == 0 then return false end
        dt = tonumber(dt) or (cfg("autopilot_tick_ms", 200) / 1000)
        if dt <= 0 or dt > 2 then dt = cfg("autopilot_tick_ms", 200) / 1000 end
        local before = #order
        local ended = false
        clock = clock + dt
        -- XZX-45: hold points and just-in-time switch lining for every train with a route (own pcall: a dispatcher
        -- error never stops a train; the trains then simply have no hold point this tick)
        local okd, errd = pcall(dispatch_step)
        if not okd then
            util.log("dispatch error: " .. tostring(errd))
            for _, s in ipairs(each()) do
                -- fail safe: a train with a route holds where the last good tick left its hold (or stops)
                if s.disp and not s.hold_head then s.hold_head, s.hold_why = (s.along or 0) + s.disp.head_off, "dispatch error: " .. tostring(errd) end
            end
        end
        for _, s in ipairs(each()) do
            if sessions[key(s.id)] == s then
                pcall(fire_status, s)   -- XZX-47
                local ok, err = pcall(step, s, dt)
                if not ok then
                    local why = "autopilot error: " .. tostring(err)
                    -- the safe stop can fail the same way: then just drop the session (never block the other trains)
                    if not pcall(stop, s, why, "safe", "disengaged", false) then
                        remove_session(s)
                        s.active, s.phase, s.reason, s.ended = false, "disengaged", why, os.time()
                        pcall(record_last, status_of(s))
                        util.log("autopilot: " .. why .. " loco " .. tostring(s.id))
                    end
                end
                if sessions[key(s.id)] ~= s then ended = true end
            end
        end
        return ended or #order < before
    end

    -- A new world: drop everything without touching the (gone) locos.
    function M.reset(reason)
        for _, s in ipairs(each()) do stop(s, reason or "world changed", "none", "world", false) end
        -- XZX-45: claims and watched routes belong to the old world
        watches, cars_now = {}, {}
        if dispatch then pcall(dispatch.release) end
    end

    -- for tests
    M._route = make_route
    M._watches = function() return watches end
    M._project = project
    return M
end
