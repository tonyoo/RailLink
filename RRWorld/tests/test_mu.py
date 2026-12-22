"""XZX-37 tests for RRWorld/Scripts/mu.lua (multi-loco MU sync) and the multi-loco cruise / auto-stop in
autopilot.lua, run against a train rig (mu_sim.lua) with lupa's Lua 5.4 (the UE4SS Lua version).
Usage: python3 test_mu.py [scripts_dir]   (default ../Scripts)"""
import sys, os
try:
    from lupa.lua54 import LuaRuntime
except ImportError:
    from lupa import LuaRuntime
HERE = os.path.dirname(os.path.abspath(__file__))
SCRIPTS = os.path.abspath(sys.argv[1] if len(sys.argv) > 1 else os.path.join(HERE, "..", "Scripts")) + "/"
fails = 0
def check(name, ok, extra=""):
    global fails
    print(("PASS " if ok else "FAIL ") + name + (" " + extra if extra else ""))
    if not ok: fails += 1

def lua_lit(v):
    if isinstance(v, dict): return "{" + ",".join("%s=%s" % (k, lua_lit(x)) for k, x in v.items()) + "}"
    if isinstance(v, (list, tuple)): return "{" + ",".join(lua_lit(x) for x in v) + "}"
    if isinstance(v, bool): return "true" if v else "false"
    if isinstance(v, str): return '"%s"' % v
    if v is None: return "nil"
    return repr(v)

def rig(sc):
    L = LuaRuntime(unpack_returned_tuples=True)
    mk = L.eval('dofile("%s/mu_sim.lua")' % HERE)
    return L, mk(SCRIPTS, L.eval("(" + lua_lit(sc) + ")"))

def train(locos, n=None):
    """locos: {index: flip}; n cars in total (plain cars elsewhere)."""
    n = n or max(locos)
    return [dict(loco=True, flip=locos[i]) if i in locos else {} for i in range(1, n + 1)]

def consist(r, i):
    c = r.mu.consist_of(r.id(i))
    if c is None: return None
    ids = {r.id(j): j for j in range(1, len(r.cars) + 1)}
    return {ids[c.locos[k].id]: c.locos[k].rel for k in range(1, len(c.locos) + 1)}

def rel(r, a, b):
    c = consist(r, a)
    return None if c is None or b not in c else c[a] * c[b]

def loco(r, i): return r.cars[i]
def tr(r): return [r.trace[i] for i in range(1, len(r.trace) + 1)]
def ap_cmd(L, r, args): return r.ap.command(L.eval("(" + lua_lit(args) + ")"))
def mu_cmd(L, r, args): return r.mu.command(L.eval("(" + lua_lit(args) + ")"))

# ================================================================ 1. topological facing
cases = [
    ("double-header nose-to-tail", train({1: False, 2: False}), 1, 2, 1),
    ("double-header back-to-back", train({1: False, 2: True}), 1, 2, -1),
    ("tender-to-tender (loco, tender, tender reversed, loco reversed)",
     [dict(loco=True), {}, dict(flip=True), dict(loco=True, flip=True)], 1, 4, -1),
    ("60-car train, DPU pusher at the back facing forward", train({1: False, 62: False}, 62), 1, 62, 1),
    ("60-car train, DPU pusher at the back facing backward", train({1: False, 62: True}, 62), 1, 62, -1),
    ("60-car train, lead turned around, pusher forward", train({1: True, 62: False}, 62), 1, 62, -1),
    ("mixed cars flipped in between do not matter", [dict(loco=True), dict(flip=True), {}, dict(flip=True), dict(loco=True)], 1, 5, 1),
]
for label, cars, a, b, want in cases:
    for order in ("lead id lower", "helper id lower"):
        cs = [dict(c) for c in cars]
        if order == "helper id lower":   # the walk starts from the lowest id: make it the helper
            cs[a - 1]["addr"] = 0x9000; cs[b - 1]["addr"] = 0x100
        L, r = rig({"cars": cs})
        r.graph()
        got = rel(r, a, b)
        check("facing %s (%s): %+d" % (label, order, want), got == want, "got %s" % got)
# three locos: lead, mid-train helper reversed, pusher forward
L, r = rig({"cars": train({1: False, 30: True, 60: False}, 60)})
r.graph()
c = consist(r, 1)
check("facing 3 locos (lead +1, mid helper reversed -1, pusher +1)", c is not None and len(c) == 3 and rel(r, 1, 30) == -1 and rel(r, 1, 60) == 1 and rel(r, 30, 60) == -1, str(c))
# a single loco with cars is not a multi-loco train; two separate single-loco trains neither
L, r = rig({"cars": train({1: False}, 10)})
r.graph()
check("one loco + cars: no MU consist, nothing to tick", r.mu.consist_of(r.id(1)) is None and not r.mu.active())
L, r = rig({"cars": train({1: False, 6: False}, 10)})
r.uncouple(5); r.graph()
check("two locos in separate trains: no MU consist", not r.mu.active())
# a one-way link (a car that does not point back) stops the walk
L, r = rig({"cars": train({1: False, 3: False}, 3)})
r.cars[2].props.CoupledCarRear = None
r.graph()
check("a one-way coupler link is not trusted (no consist across it)", not r.mu.active())

# ================================================================ 2. manual MU sync
L, r = rig({"cars": train({1: False, 2: True}, 12)})   # back-to-back double header, 10 cars
r.graph()
r.step()   # first tick: records the levers, writes nothing
w0 = r.writes()
check("first tick only records the levers (no writes)", w0 == 0, "writes %d" % w0)
lead, helper = loco(r, 1), loco(r, 2)
lead.reg = 0.5; r.step()
check("lead regulator 0.50 -> helper regulator 0.50", abs(helper.reg - 0.5) < 0.01, "%.2f" % helper.reg)
lead.brake = 0.3; r.step()
check("lead brake 0.30 -> helper brake 0.30", abs(helper.brake - 0.3) < 0.01, "%.2f" % helper.brake)
lead.rev = 0.7; r.step()
check("lead reverser +0.70 -> back-to-back helper reverser -0.70 (inverted)", abs(helper.rev + 0.7) < 0.01, "%.2f" % helper.rev)
w1 = r.writes()
for _ in range(25): r.step()
check("no feedback: 25 more ticks write nothing and nothing moves", r.writes() == w1 and abs(lead.reg - 0.5) < 1e-9 and abs(helper.reg - 0.5) < 1e-9
      and abs(lead.rev - 0.7) < 1e-9 and abs(helper.rev + 0.7) < 1e-9, "writes %d -> %d" % (w1, r.writes()))
check("lead levers never written by the sync of its own move", lead.writes == 0, "lead writes %d" % lead.writes)
# a helper lever moved in game mirrors back to the lead (no fighting)
helper.reg = 0.2; r.step()
check("helper regulator 0.20 in game -> lead follows to 0.20", abs(lead.reg - 0.2) < 0.01 and abs(helper.reg - 0.2) < 1e-9, "lead %.2f helper %.2f" % (lead.reg, helper.reg))
helper.rev = 0.6; r.step()
check("helper reverser +0.60 -> lead reverser -0.60", abs(lead.rev + 0.6) < 0.01, "%.2f" % lead.rev)
w2 = r.writes()
for _ in range(10): r.step()
check("no fighting afterwards (no writes, levers steady)", r.writes() == w2 and abs(lead.reg - 0.2) < 1e-9 and abs(helper.reg - 0.2) < 1e-9)
# a slow drag (0.02 per tick, below eps per tick) still follows once it adds up
for k in range(5):
    lead.reg = 0.2 + 0.02 * (k + 1); r.step()
check("slow drag on the lead still followed (helper within 0.03)", abs(helper.reg - lead.reg) <= 0.03 + 1e-9, "lead %.2f helper %.2f" % (lead.reg, helper.reg))
# nose-to-tail: the reverser is copied as is
L, r = rig({"cars": train({1: False, 2: False}, 5)})
r.graph(); r.step()
loco(r, 1).rev = -0.5; r.step()
check("nose-to-tail: lead reverser -0.50 -> helper -0.50", abs(loco(r, 2).rev + 0.5) < 0.01, "%.2f" % loco(r, 2).rev)
# 60-car train with a reversed DPU pusher
L, r = rig({"cars": train({1: False, 62: True}, 62)})
r.graph(); r.step()
loco(r, 1).rev = 0.8; loco(r, 1).reg = 0.6; r.step()
check("60-car train: pusher (reversed) gets reverser -0.80 and regulator 0.60", abs(loco(r, 62).rev + 0.8) < 0.01 and abs(loco(r, 62).reg - 0.6) < 0.01,
      "rev %.2f reg %.2f" % (loco(r, 62).rev, loco(r, 62).reg))

# ---- toggle off / on
L, r = rig({"cars": train({1: False, 2: True}, 4)})
r.graph(); r.step()
ok, msg = mu_cmd(L, r, {"id": r.id(2), "enabled": False})
check("mu_sync off from the map: " + str(msg), ok)
loco(r, 1).reg = 0.7; r.step(); r.step()
check("MU off: the helper does not follow", loco(r, 2).reg == 0 and r.writes() == 0, "helper %.2f" % loco(r, 2).reg)
st = r.mu.status_omap()
check("status shows the train with sync off", st.kvs[3][2][1].kvs[1][2] is False)
ok, msg = mu_cmd(L, r, {"id": r.id(1), "enabled": True})
r.step()
check("MU back on: nothing jumps (levers re-read, no writes)", ok and loco(r, 2).reg == 0 and r.writes() == 0, msg)
loco(r, 1).brake = 0.4; r.step()
check("MU back on: the next move is followed", abs(loco(r, 2).brake - 0.4) < 0.01)
r.graph()
loco(r, 1).reg = 0.1; r.step()
check("toggle survives a graph rebuild (same locos)", abs(loco(r, 2).reg - 0.1) < 0.01)
ok, msg = mu_cmd(L, r, {"id": "NOPE", "enabled": True})
check("mu_sync on a loco without a helper is refused", not ok, msg)
ok, msg = mu_cmd(L, r, {"id": r.id(1), "enabled": "yes"})
check("mu_sync needs a boolean", not ok, msg)
# global default off
L, r = rig({"cars": train({1: False, 2: False}, 3), "config": {"mu_sync_default": False}})
r.graph(); r.step()
loco(r, 1).reg = 0.5; r.step()
check("mu_sync_default = false: not synced until switched on", loco(r, 2).reg == 0)
L, r = rig({"cars": train({1: False, 2: False}, 3), "config": {"allow_mu_sync": False}})
r.graph(); r.step()
loco(r, 1).reg = 0.5; r.step()
ok, msg = mu_cmd(L, r, {"id": r.id(1), "enabled": True})
check("allow_mu_sync = false: never synced, toggle refused", loco(r, 2).reg == 0 and not ok, msg)

# ---- uncoupling
L, r = rig({"cars": train({1: False, 2: True}, 6)})
r.graph(); r.step()
loco(r, 1).reg = 0.3; r.step()
r.uncouple(1); r.graph()
loco(r, 1).reg = 0.9; r.step()
check("uncoupled: the helper stops following at once (next graph)", abs(loco(r, 2).reg - 0.3) < 0.01 and not r.mu.active(), "helper %.2f" % loco(r, 2).reg)
check("uncoupled: logged", any("no longer in a multi-loco train" in r.logs[i] for i in range(1, len(r.logs) + 1)))
# a loco that disappears between graph updates
L, r = rig({"cars": train({1: False, 2: False, 3: False}, 3)})
r.graph(); r.step()
r.cars[3].dead = True
loco(r, 1).reg = 0.4; r.step()
check("a destroyed loco is dropped, the others still sync", abs(loco(r, 2).reg - 0.4) < 0.01)

# ---- map engine_control: the rest of the train follows right away
L, r = rig({"cars": train({1: False, 2: True}, 4)})
r.graph(); r.step()
loco(r, 1).rev = 0.5   # as if do_engine just set it
note, n = r.mu.after_control(r.id(1), "reverser", 0.5)
check("map engine_control reverser 0.50 -> helper -0.50 at once: %s" % note, abs(loco(r, 2).rev + 0.5) < 0.01 and n == 1)
w = r.writes()
r.step(); r.step()
check("map control: no echo on the next ticks", r.writes() == w)
note, n = r.mu.after_control(r.id(1), "whistle", 1)
check("map control: whistle is not synced", note == "")

# commands.lua: engine_control syncs, mu_sync routed (host only)
for netmode, want in ((1, True), (3, False)):
    L, r = rig({"cars": train({1: False, 2: True}, 4)})
    r.graph(); r.step()
    res = L.execute('''
        local r, dir, netmode = ...
        local config, util = r.config, r.util
        config.auto_brake_locos_on_load = false
        local acks, inbox = {}, {}
        local ipc = { ack = function(b, id, cmd, ok, msg) acks[#acks + 1] = { id = id, cmd = cmd, ok = ok, msg = msg } end,
            poll_inbox = function(fn) for _, o in ipairs(inbox) do fn(o) end inbox = {} return true end }
        local export = { boot_id = function() return "B" end }
        local gm = { IsValid = function() return true end, GetFullName = function() return "GM_C /Game/Maps/X.X:PersistentLevel.GM" end,
            GetWorld = function() return { GetNetMode = function() return netmode end } end }
        local frames = FindAllOf
        FindAllOf = function(name) if name == "arrGameModeBase" then return { gm } end return frames(name) end
        local cmds = dofile(dir .. "commands.lua")(config, util, ipc, export, r.ap, r.mu)
        inbox[1] = { id = 7, cmd = "engine_control", args = { id = r.id(1), control = "regulator", value = 0.45 } }
        inbox[2] = { id = 8, cmd = "engine_control", args = { id = r.id(1), control = "reverser", value = 0.6 } }
        inbox[3] = { id = 9, cmd = "mu_sync", args = { id = r.id(2), enabled = false } }
        cmds.poll()
        return acks[1] and acks[1].ok, acks[1] and acks[1].msg or "", acks[3] and acks[3].ok, acks[3] and acks[3].msg or ""
    ''', r, SCRIPTS, netmode)
    ok1, msg1, ok3, msg3 = res
    if want:
        check("commands.lua engine_control on an MU train syncs the helper: %s" % msg1,
              ok1 and abs(loco(r, 2).reg - 0.45) < 0.01 and abs(loco(r, 2).rev + 0.6) < 0.01 and "MU" in msg1)
        check("commands.lua mu_sync routed: %s" % msg3, ok3 is True)
    else:
        check("commands.lua refuses engine_control / mu_sync off host", not ok1 and not ok3, msg1 + " / " + msg3)

# ================================================================ 3. multi-loco cruise
L, r = rig({"cars": train({1: False, 12: True}, 12), "train_kg": 500000})
lead, helper = loco(r, 1), loco(r, 12)
lead.rev = 0.6   # the player put the lead in gear; the reversed pusher is still in neutral
r.graph(); r.step()
lead.rev = 0.6; helper.rev = 0.0   # (MU would have mirrored it; simulate a pusher left in neutral with MU off before)
ok, msg = ap_cmd(L, r, {"action": "engage", "id": r.id(1), "mode": "cruise", "target_ms": 8})
check("cruise engages on a 2-loco train: " + str(msg), ok and "2 locos" in msg)
check("engage aligns the reversed helper's reverser to -0.60", abs(helper.rev + 0.6) < 0.01, "%.2f" % helper.rev)
st = r.ap.status()
check("autopilot status: loco_count 2, helper facing -1", st.loco_count == 2 and st.helpers[1].facing == -1)
r.run(240)
t = tr(r)
check("both locos get the same regulator every tick", all(abs(p["reg1"] - p["reg2"]) < 0.011 for p in t), "max diff %.3f" % max(abs(p["reg1"] - p["reg2"]) for p in t))
check("both locos get the same brake every tick", all(abs(p["brake1"] - p["brake2"]) < 0.011 for p in t))
tail = [p["v"] for p in t if p["t"] > 180]
check("2-loco cruise holds 8 +/- 0.4 m/s", all(abs(v - 8) <= 0.4 for v in tail), "min %.2f max %.2f" % (min(tail), max(tail)))
check("still engaged", r.ap.status().active)
reach2 = next((p["t"] for p in t if p["v"] >= 7.75), None)
# the same train with one loco (MU off) is slower to reach the speed: proof the helper pulls
L1, r1 = rig({"cars": train({1: False, 12: True}, 12), "train_kg": 500000, "config": {"mu_sync_default": False}})
loco(r1, 1).rev = 0.6
r1.graph()
ok1, msg1 = ap_cmd(L1, r1, {"action": "engage", "id": r1.id(1), "mode": "cruise", "target_ms": 8})
r1.run(240)
reach1 = next((p["t"] for p in tr(r1) if p["v"] >= 7.75), None)
check("MU off: cruise drives the lead only (helper untouched)", ok1 and loco(r1, 12).writes == 0 and "locos" not in msg1, msg1)
check("the reversed helper pulls the same way (2 locos reach 8 m/s sooner: %.0f s vs %.0f s)" % (reach2 or -1, reach1 or -1),
      reach2 is not None and (reach1 is None or reach2 < reach1 - 5))
# MU does not fight the autopilot: after a disengage the levers stay and nothing jumps
w = r.writes()
ok, msg = ap_cmd(L, r, {"action": "disengage", "id": r.id(1)})
r.step(); r.step()
after = r.writes()
check("disengage closes both regulators", ok and lead.reg == 0 and helper.reg == 0)
r.step()
check("MU resumes quietly after the autopilot (no writes)", r.writes() == after)
lead.brake = 0.5; r.step()
check("MU resumes: lead brake followed by the helper", abs(helper.brake - 0.5) < 0.01)

# ---- helper wheel slip trims the whole train
L, r = rig({"cars": [dict(loco=True)] + [{}] * 8 + [dict(loco=True, flip=True, adhesion_n=30000)], "train_kg": 500000})
loco(r, 1).rev = 0.6
r.graph()
ap_cmd(L, r, {"action": "engage", "id": r.id(1), "mode": "cruise", "target_ms": 8})
r.run(200)
t = tr(r)
si = next((i for i, p in enumerate(t) if p["slip2"]), None)
check("the helper slips in the low-adhesion rig (lead does not)", si is not None and not any(p["slip1"] for p in t))
if si is not None:
    before = t[si - 1]["reg1"]
    cut = t[si]["reg1"]
    check("helper slip: regulator cut on both locos within one step", cut <= before * 0.65 + 1e-6 and abs(t[si]["reg2"] - cut) < 0.011, "%.3f -> %.3f" % (before, cut))
    check("helper slip: phase 'slip' reported", any(p["phase"] == "slip" for p in t[si:si + 3]))
share = sum(1 for p in t if p["slip2"]) / len(t)
check("helper slip: slipping less than 15% of the time", share < 0.15, "%.1f%%" % (share * 100))
check("helper slip: still engaged", r.ap.status().active)

# ---- manual override from either loco
for who, lever, attr, val in (("lead", "regulator", "reg", 0.9), ("helper", "regulator", "reg", 0.9), ("helper", "brake", "brake", 0.7),
                               ("helper", "reverser", "rev", 0.0), ("lead", "reverser", "rev", 0.0)):
    L, r = rig({"cars": train({1: False, 2: True}, 8)})
    loco(r, 1).rev = 0.6
    r.graph(); r.step()
    ap_cmd(L, r, {"action": "engage", "id": r.id(1), "mode": "cruise", "target_ms": 6})
    target = loco(r, 1) if who == "lead" else loco(r, 2)
    def hook(t, target=target, attr=attr, val=val):
        if 20 <= t < 20.06: setattr(target, attr, val)
    r.run(25, hook)
    st = r.ap.status()
    reason = str(st.reason)
    named = ("helper" in reason) if who == "helper" else ("helper" not in reason)
    check("manual override (%s on the %s) disengages: %s" % (lever, who, reason),
          not st.active and lever in reason and named)
    check("  ... and the lever is left where the player put it", abs(getattr(target, attr) - val) < 1e-9)

# ---- helper uncouples mid-run, then the lead disappears
L, r = rig({"cars": train({1: False, 2: False}, 6)})
loco(r, 1).rev = 0.6
r.graph()
ap_cmd(L, r, {"action": "engage", "id": r.id(1), "mode": "cruise", "target_ms": 5})
r.run(20)
r.uncouple(1)
r.cars[2].detached = True
hreg = loco(r, 2).reg
r.run(10)
st = r.ap.status()
check("helper uncoupled mid-run: dropped, cruise continues with 1 loco", st.active and st.loco_count == 1, "count %s" % st.loco_count)
check("dropped helper is no longer driven", abs(loco(r, 2).reg - hreg) < 1e-9)
check("dropped helper logged", any("dropped" in r.logs[i] for i in range(1, len(r.logs) + 1)))
L, r = rig({"cars": train({1: False, 2: False}, 6)})
loco(r, 1).rev = 0.6
r.graph()
ap_cmd(L, r, {"action": "engage", "id": r.id(1), "mode": "cruise", "target_ms": 5})
r.run(10)
loco(r, 2).dead = True
r.run(3)
check("helper destroyed mid-run: dropped, still engaged", r.ap.status().active and r.ap.status().loco_count == 1)
loco(r, 1).dead = True
r.run(1)
check("lead destroyed: autopilot stops (loco no longer exists)", not r.ap.status().active and "no longer exists" in str(r.ap.status().reason))
# neutral lead still refused, helper untouched
L, r = rig({"cars": train({1: False, 2: True}, 4)})
r.graph()
ok, msg = ap_cmd(L, r, {"action": "engage", "id": r.id(1), "mode": "cruise", "target_ms": 5})
check("lead reverser in neutral: refused, helper reverser untouched", not ok and loco(r, 2).writes == 0, msg)

# ================================================================ 4. multi-loco auto-stop
pts = [[i * 5000, 0, 0] for i in range(41)]   # 2 km straight
L, r = rig({"cars": train({1: False, 2: True}, 30), "train_kg": 900000, "tractive_n": 90000, "brake_n": 160000})
loco(r, 1).rev = 0.6
r.graph()
ok, msg = ap_cmd(L, r, {"action": "engage", "id": r.id(1), "mode": "auto_stop", "target_ms": 10, "points": pts,
                        "stop_cm": 180000, "tol_cm": 300, "train_mass_kg": 900000, "loco_mass_kg": 60000})
check("auto-stop engages on a 2-loco train: " + str(msg), ok and abs(loco(r, 2).rev + 0.6) < 0.01)
r.run(900)
st = r.ap.status()
miss = (r.W.s - 180000) / 100
check("2-loco auto-stop: arrived within the 3 m stop zone", st.phase == "arrived" and abs(miss) <= 3, "miss %.1f m, %s" % (miss, st.reason))
check("2-loco auto-stop: both locos end with regulator 0 and full brake", loco(r, 1).reg == 0 and loco(r, 2).reg == 0 and loco(r, 1).brake == 1 and loco(r, 2).brake == 1)
t = tr(r)
check("2-loco auto-stop: same regulator / brake on both all the way", all(abs(p["reg1"] - p["reg2"]) < 0.011 and abs(p["brake1"] - p["brake2"]) < 0.011 for p in t))
# MU auto-stop from neutral: lead set for the route, helper = lead x facing
L, r = rig({"cars": train({1: False, 2: True}, 8), "train_kg": 400000})
r.graph()
ok, msg = ap_cmd(L, r, {"action": "engage", "id": r.id(1), "mode": "auto_stop", "target_ms": 8, "points": pts,
                        "stop_cm": 180000, "tol_cm": 300, "hold_pressure": False})
check("MU auto-stop from neutral sets the lead reverser: " + str(msg), ok and abs(loco(r, 1).rev - 1.0) < 0.02, "rev %.2f" % loco(r, 1).rev)
check("MU auto-stop from neutral sets the reversed helper to -1.00", abs(loco(r, 2).rev + 1.0) < 0.02, "rev %.2f" % loco(r, 2).rev)
# lead already in reverse from rest: flip lead, helper follows
L, r = rig({"cars": train({1: False, 2: True}, 8), "train_kg": 400000})
loco(r, 1).rev = -0.55
r.graph()
ok, msg = ap_cmd(L, r, {"action": "engage", "id": r.id(1), "mode": "auto_stop", "target_ms": 8, "points": pts,
                        "stop_cm": 180000, "tol_cm": 300, "hold_pressure": False})
check("MU auto-stop flips a backwards lead to +0.55", ok and abs(loco(r, 1).rev - 0.55) < 0.02, "rev %.2f" % loco(r, 1).rev)
check("MU auto-stop helper follows the flipped lead (reversed facing -> -0.55)", abs(loco(r, 2).rev + 0.55) < 0.02, "rev %.2f" % loco(r, 2).rev)
# stop-and-reverse: after the first leg the lead and helper reversers flip together
leg1 = [[i * 1000, 0, 0] for i in range(21)]          # 200 m +X
leg2 = [[20000 - i * 1000, 0, 0] for i in range(13)]  # back 120 m
L, r = rig({"cars": train({1: False, 2: True}, 6), "train_kg": 400000})
r.graph()
ok, msg = ap_cmd(L, r, {"action": "engage", "id": r.id(1), "mode": "auto_stop", "target_ms": 8, "points": leg1,
                        "stop_cm": 19600, "tol_cm": 400, "hold_pressure": False,
                        "legs": [{"points": leg2, "stop_cm": 11600, "tol_cm": 400}], "legs_n": 2})
check("MU multi-leg reverse engages: " + str(msg), ok, str(msg)[:160])
if ok:
    flipped = {"lead": None, "help": None}
    def hook_mu(t):
        st = r.ap.status()
        if st.leg == 2 and flipped["lead"] is None:
            flipped["lead"] = loco(r, 1).rev
            flipped["help"] = loco(r, 2).rev
    r.run(500, hook_mu)
    st = r.ap.status()
    check("MU multi-leg: reached leg 2", flipped["lead"] is not None, "phase %s leg %s" % (st.phase, st.leg))
    if flipped["lead"] is not None:
        check("MU multi-leg: lead reverser flipped for the return", flipped["lead"] < -0.4, "rev %.2f" % flipped["lead"])
        check("MU multi-leg: reversed helper synced (opposite of lead)", flipped["help"] > 0.4, "rev %.2f" % flipped["help"])
    check("MU multi-leg: arrived at the final destination", st.phase == "arrived" and not st.active,
          "phase %s reason %s" % (st.phase, st.reason))

# ================================================================ 5. status for the map, export wiring
L, r = rig({"cars": train({1: False, 2: True}, 4)})
r.graph()
js = L.execute('''
    local r, dir = ...
    local ipc = dofile(dir .. "ipc.lua")(r.config, r.util)
    return ipc.encode(r.mu.status_omap())
''', r, SCRIPTS)
check("world.json mu block lists the train, its locos and facing", '"consists":[{"enabled":true,"driven":false,"count":2,"locos":[{"id":"' in js and '"facing":-1' in js, js)
loco(r, 1).rev = 0.6
ap_cmd(L, r, {"action": "engage", "id": r.id(1), "mode": "cruise", "target_ms": 5})
js = L.execute('''
    local r, dir = ...
    local ipc = dofile(dir .. "ipc.lua")(r.config, r.util)
    return ipc.encode(r.ap.status_omap()) .. "|" .. ipc.encode(r.mu.status_omap())
''', r, SCRIPTS)
check("world.json autopilot block: loco_count 2 and the helper", '"loco_count":2' in js and '"helpers":[{"id":"' in js, js[:300])
check("world.json mu block: the train is driven by the autopilot", '"driven":true' in js)

# export.lua builds the coupler graph from the rows it already reads (mock world, 60 cars, a pusher at the back)
for flip, want in ((False, 1), (True, -1)):
    L = LuaRuntime(unpack_returned_tuples=True)
    L.execute("os.getenv = (function(f) return function(k) return f(k) end end)(os.getenv)")
    out = L.execute('''
        local here, dir, flip = ...
        local res = dofile(here .. "/mock_world.lua")(dir, { cars = 60, tracks = 50 })
        local m = res.mock
        local util = m.util
        local n = #m.cars - 1        -- the last real car (the preview is last in the list)
        local last = m.car_props[63]
        local function p(v) return setmetatable({ IsValid = function() return true end }, { __index = function(_, k) if k == "OpenPercentage" or k == "BrakeValue" or k == "ForwardValue" then return v end end }) end
        last.bIsLoco = true; last.MyRegulator = p(0); last.MyReverser = p(0); last.MyBrake = p(0)
        if flip then last.CoupledCarFront, last.CoupledCarRear = last.CoupledCarRear, last.CoupledCarFront end
        local mu = dofile(dir .. "mu.lua")({}, util)
        m.export.set_mu(mu)
        local before = 0
        res.run(1, 1)
        local c = mu.consist_of(util.id_of(m.cars[1]))
        local w = m.wrote["world.json"]
        return c and #c.locos or 0, c and (c.locos[1].rel * c.locos[2].rel) or 0, w[#w]
    ''', HERE, SCRIPTS, flip)
    count, facing, wj = out
    check("export.lua -> mu: 60-car mock train with a pusher %s: 2 locos, facing %+d" % ("reversed" if flip else "forward", want),
          count == 2 and facing == want, "count %s facing %s" % (count, facing))
check("export.lua: world.json carries the mu block", '"mu":{"allowed":true' in wj, wj[wj.find('"mu":'):][:160])

print()
print("FAILED %d" % fails if fails else "ALL PASS")
sys.exit(1 if fails else 0)
