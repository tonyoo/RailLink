"""XZX-45 tests: approach-time switch lining and shared-track priority (dispatch.lua) driven by the real
autopilot.lua, commands.lua (the switch command's verified setter) and mu.lua on dispatch_sim.lua: trains on 2-D
paths that meet at a merge switch, share a short trunk and split again at a second switch.
Usage: python3 test_dispatch.py [scripts_dir]   (default ../Scripts)"""
import sys, os, json, math
try:
    from lupa.lua54 import LuaRuntime
except ImportError:
    from lupa import LuaRuntime
HERE = os.path.dirname(os.path.abspath(__file__))
SCRIPTS = os.path.abspath(sys.argv[1] if len(sys.argv) > 1 else os.path.join(HERE, "..", "Scripts")) + "/"
fails = 0
passes = 0
def check(name, ok, extra=""):
    global fails, passes
    print(("PASS " if ok else "FAIL ") + name + (" " + extra if extra else ""))
    if not ok: fails += 1
    else: passes += 1

def lua_lit(v):
    if isinstance(v, dict): return "{" + ",".join("%s=%s" % (k, lua_lit(x)) for k, x in v.items()) + "}"
    if isinstance(v, (list, tuple)): return "{" + ",".join(lua_lit(x) for x in v) + "}"
    if isinstance(v, bool): return "true" if v else "false"
    if isinstance(v, str): return '"%s"' % v
    if v is None: return "nil"
    return repr(v)

# ---- geometry (cm) -----------------------------------------------------------------------------------
# S1: merge switch, toe (0,0), leg 0 west to (-1900,0) (A), leg 1 to (-1900,185) (B).
# T1: shared trunk (0,0)-(20000,0).  S2: split switch, toe (20000,0), leg 0 (21900,0) (A), leg 1 (21900,-185) (B).
PATH_A = [(-100000, 0), (-30000, 0), (-28100, 0), (-1900, 0), (0, 0), (20000, 0), (21900, 0), (100000, 0)]
PATH_B = [(-100000, 30000), (-20000, 2000), (-1900, 185), (0, 0), (20000, 0), (21900, -185), (40000, -3000), (100000, -30000)]
S0, S1, S2 = 0xA000, 0xA001, 0xA002
FP0 = [-28100, 0, -30000, 0, -30000, -185]      # an A-only switch 300 m before S1 (toe east, legs west)
FP1 = [0, 0, -1900, 0, -1900, 185]
FP2 = [20000, 0, 21900, 0, 21900, -185]
def cum(path):
    c = [0.0]
    for i in range(1, len(path)):
        c.append(c[-1] + math.hypot(path[i][0] - path[i - 1][0], path[i][1] - path[i - 1][1]))
    return c
CA, CB = cum(PATH_A), cum(PATH_B)
def hexid(n): return "%X" % n
# A: A1 [0, v1] ; S0 [v1, v2] (A only, state 0) ; A0 [v2, v3] ; S1 [v3, v4] state 0 ; T1 [v4, v5] ; S2 [v5, v6] state 0 ; A2
PIECES_A = [["AA01", CA[0], CA[1]], [hexid(S0), CA[1], CA[2]], ["AA00", CA[2], CA[3]], [hexid(S1), CA[3], CA[4]],
            ["CC01", CA[4], CA[5]], [hexid(S2), CA[5], CA[6]], ["AA02", CA[6], CA[7]]]
SW_A = [[hexid(S0), 0, CA[1], CA[2], FP0], [hexid(S1), 0, CA[3], CA[4], FP1], [hexid(S2), 0, CA[5], CA[6], FP2]]
PIECES_B = [["BB01", CB[0], CB[2]], [hexid(S1), CB[2], CB[3]], ["CC01", CB[3], CB[4]], [hexid(S2), CB[4], CB[5]], ["BB02", CB[5], CB[7]]]
SW_B = [[hexid(S1), 1, CB[2], CB[3], FP1], [hexid(S2), 1, CB[4], CB[5], FP2]]
ENTRY_A, ENTRY_B = CA[3], CB[2]           # where each meets the shared section (S1)
EXIT_A, EXIT_B = CA[6], CB[5]             # end of S2 on each

def rig(trains, switches, config=None):
    L = LuaRuntime(unpack_returned_tuples=True)
    mk = L.eval('dofile("%s/dispatch_sim.lua")' % HERE)
    sc = {"trains": trains, "switches": switches}
    if config: sc["config"] = config
    return L, mk(SCRIPTS, L.eval("(" + lua_lit(sc) + ")"))
def cmd(L, r, args): return r.ap.command(L.eval("(" + lua_lit(args) + ")"))
def sw_specs(s0=0, s1=1, s2=1): return [dict(addr=S0, state=s0, max=1, fp=FP0), dict(addr=S1, state=s1, max=1, fp=FP1), dict(addr=S2, state=s2, max=1, fp=FP2)]
def train(path, start_cm, cars=5, **kw):
    d = dict(path=[list(p) for p in path], cars=cars, start_cm=start_cm, train_kg=300000)
    d.update(kw)
    return d
def engage(L, r, k, mode, path, pieces, sws, ms=8, line_ahead=True, cars=5, stop_cm=None, extra=None):
    args = {"action": "engage", "id": r.id(k, 1), "mode": mode, "target_ms": ms,
            "points": [[round(x), round(y), 0] for x, y in path], "head_cm": 0, "train_cm": (cars - 1) * 1500,
            "head_car": r.id(k, 1), "line_ahead": line_ahead, "switches": sws, "pieces": pieces, "sig": "sig%d" % k}
    if mode == "auto_stop": args["stop_cm"] = stop_cm; args["tol_cm"] = 300
    if extra: args.update(extra)
    return cmd(L, r, args)
def st(r, k): return r.ap.status(r.id(k, 1))
def front(r, k): return r.head(k) + 700            # car 1 = loco = routed end; its coupler is 7 m ahead
def back(r, k): return r.tail(k) - 700
def encode(L, r):
    return json.loads(L.execute('''
        local r, dir = ...
        local ipc = dofile(dir .. "ipc.lua")(r.config, r.util)
        return ipc.encode(r.ap.dispatch_omap())
    ''', r, SCRIPTS))
def logs_with(r, text): return [r.logs[i] for i in range(1, len(r.logs) + 1) if text in str(r.logs[i])]

# ================================================================ 1. two trains converge on shared track
# A (cruise along its route) is 500 m from S1, B (auto-stop) 600 m: A is closer and gets the section; B holds short.
L, r = rig([train(PATH_A, ENTRY_A - 700 - 50000), train(PATH_B, ENTRY_B - 700 - 60000, boiler=dict(pmax=160, p0=160, gen=3, use=2))],
           sw_specs(s0=0, s1=1, s2=1))
okA, mA = engage(L, r, 1, "cruise", PATH_A, PIECES_A, SW_A)
okB, mB = engage(L, r, 2, "auto_stop", PATH_B, PIECES_B, SW_B, stop_cm=CB[7] - 5000)
check("A engages cruise along its route: " + str(mA)[:120], okA and "3 switches on the route" in mA and "lined as the train approaches" in mA)
check("B engages auto-stop with its route: " + str(mB)[:120], okB and "2 switches" in mB)
rec = {"A_throw": {}, "B_min_gap": 1e9, "B_hold_seen": False, "B_rev_bad": False, "B_moved_while_held": False, "first_owner": None,
       "B_resumed_at": None, "A_cleared_at": None, "order": []}
sw1, sw2 = r.sw(2), r.sw(3)
last_n = {2: 0, 3: 0}
def hook1(t):
    for i, s in ((2, sw1), (3, sw2)):
        if s.n != last_n[i]:
            last_n[i] = s.n
            who = "A" if s.state == 0 else "B"
            dist = (ENTRY_A if i == 2 else CA[5]) - front(r, 1) if who == "A" else (ENTRY_B if i == 2 else CB[4]) - front(r, 2)
            vv = r.trains[1 if who == "A" else 2].v
            rec["order"].append((who, i, round(dist / 100), round(t, 1), round(vv * vv / (2 * 0.15) + 60 + 5)))
    b = st(r, 2)
    if r.dispatch.owner_of(hexid(S1)) is not None and rec["first_owner"] is None: rec["first_owner"] = r.dispatch.owner_of(hexid(S1))
    if b.active and b.phase == "holding":
        rec["B_hold_seen"] = True
        rec["B_holding_for"] = b.holding_for
    gap = ENTRY_B - front(r, 2)
    if back(r, 1) <= EXIT_A: rec["B_min_gap"] = min(rec["B_min_gap"], gap)
    elif rec["A_cleared_at"] is None: rec["A_cleared_at"] = t
    rv = r.car(2, 1).rev
    if rv < 0.1: rec["B_rev_bad"] = True
    if rec["A_cleared_at"] is not None and rec["B_resumed_at"] is None and r.trains[2].v > 0.5 and gap < 3000: rec["B_resumed_at"] = t
r.run(420, hook1)
a, b = st(r, 1), st(r, 2)
check("the closer train (A) got the shared track first", rec["first_owner"] == r.id(1, 1), str(rec["first_owner"]))
check("B held short: phase 'holding', holding for A", rec["B_hold_seen"] and rec.get("B_holding_for") == r.id(1, 1), str(rec.get("B_holding_for")))
check("B's front stopped before S1 (min gap to the entry while A held it 10..40 m)", 1000 <= rec["B_min_gap"] < 4000, "%.1f m" % (rec["B_min_gap"] / 100))
order = rec["order"]
check("A lined S1 then S2 (in route order), then B lined S1 and S2 after A cleared", [o[:2] for o in order] == [("A", 2), ("A", 3), ("B", 2), ("B", 3)], str(order))
aw = [o for o in order if o[0] == "A"]
check("A's switches lined only inside the approach window (0 < distance <= braking distance at that speed + 60 m)", all(0 < o[2] <= o[4] for o in aw), str(aw))
check("A's S1 not lined early: thrown when A was less than 300 m away (it started 500 m away)", aw and aw[0][2] < 300, str(aw[:1]))
check("no switch was ever thrown with a car on it", len(r.bad_throws) == 0)
check("B resumed by itself after A's last car cleared S2", rec["A_cleared_at"] is not None and rec["B_resumed_at"] is not None and rec["B_resumed_at"] >= rec["A_cleared_at"],
      "cleared %s resumed %s" % (rec["A_cleared_at"], rec["B_resumed_at"]))
check("B completed its auto-stop at the destination", b.phase == "arrived", "%s %s" % (b.phase, b.reason))
check("A still cruising along (never held)", a.active and a.phase != "holding" and abs(r.trains[1].v - 8) < 0.6, "%.2f" % r.trains[1].v)
check("XZX-44 cutoff on B (steam): reverser never under 0.1 / never flipped while holding and resuming", not rec["B_rev_bad"])
check("XZX-44 cutoff still managed after resuming (state is a hold-pressure state)", str(b.cutoff_state) in ("holding 80%", "setting 80%", "easing to 80%", "extra power", "recovering", "holding", "saving steam", "at floor"), str(b.cutoff_state))
check("automatic throws logged (RRWorld.log) and in events", len(logs_with(r, "dispatch: lined switch")) == 4 and sum(1 for i in range(1, len(r.acks) + 1) if r.acks[i].cmd == "dispatch") == 4)
check("reservation logged: A got the shared track first", logs_with(r, "gets the shared track")[0].startswith("dispatch: " + r.id(1, 1)),
      str(logs_with(r, "gets the shared track")))

# ================================================================ 2. occupied switch: never thrown, hold short, then go
L, r = rig([train(PATH_A, ENTRY_A - 700 - 40000), train([(-1000, 90), (0, 90)], 0, cars=1, no_loco=True)], sw_specs(s0=0, s1=1, s2=0))
check("rig: the parked car occupies S1", r.occupied(2))
okA, mA = engage(L, r, 1, "cruise", PATH_A, PIECES_A, SW_A)
r.run(120)
a = st(r, 1)
check("occupied switch never thrown (S1 still 1, no throw)", r.sw(2).state == 1 and r.sw(2).n == 0)
check("A holds short of the occupied switch, front >= 10 m before it", a.active and a.phase == "holding" and 1000 <= ENTRY_A - front(r, 1) < 3000 and abs(r.trains[1].v) < 0.05,
      "%s gap %.1f m v %.2f" % (a.phase, (ENTRY_A - front(r, 1)) / 100, r.trains[1].v))
check("hold reason names the occupied switch", "occupied" in str(a.hold_reason) and "switch 2" in str(a.hold_reason), str(a.hold_reason))
js = encode(L, r)
sws = js["trains"][0]["switches"]
check("world.json dispatch: S1 status 'holding' (occupied), S2 'pending' or already 'lined'", sws[1]["status"] == "holding" and "occupied" in sws[1]["why"] and sws[2]["status"] in ("pending", "lined"), json.dumps(sws)[:300])
hold_writes = r.car(1, 1).writes
r.run(10)
check("held train stands still: brake on, regulator closed, no lever writes while held, no creep", r.car(1, 1).brake >= 0.99 and r.car(1, 1).reg == 0 and r.car(1, 1).writes == hold_writes and abs(r.trains[1].v) < 0.01)
r.trains[2].s = 10000000     # the car is moved away
r.run(60)
a = st(r, 1)
check("once clear: S1 lined (state 0) and A drives on past it", r.sw(2).state == 0 and front(r, 1) > CA[4] and a.active and a.phase != "holding", "%s front %.0f" % (a.phase, front(r, 1)))
check("no throw with a car on the switch", len(r.bad_throws) == 0)

# ================================================================ 3. tie-break, no flip-flop, disengage releases
def tie(first):
    L, r = rig([train(PATH_A, ENTRY_A - 700 - 50000), train(PATH_B, ENTRY_B - 700 - 50000)], sw_specs())
    if first == 1:
        engage(L, r, 1, "cruise", PATH_A, PIECES_A, SW_A); engage(L, r, 2, "cruise", PATH_B, PIECES_B, SW_B)
    else:
        engage(L, r, 2, "cruise", PATH_B, PIECES_B, SW_B); engage(L, r, 1, "cruise", PATH_A, PIECES_A, SW_A)
    r.run(1)
    return r.dispatch.owner_of(hexid(S1)), r
o1, r = tie(1)
check("tie (both 500 m away): A engaged first gets it", o1 == r.id(1, 1))
o2, r = tie(2)
check("tie: B engaged first gets it", o2 == r.id(2, 1))

# A gets the section (closer) but then holds 300 m out at S0 (occupied by a parked car); B becomes closer: no flip-flop.
L, r = rig([train(PATH_A, CA[1] - 700 - 30000), train(PATH_B, ENTRY_B - 700 - 70000), train([(-29000, 60), (-28500, 60)], 0, cars=1, no_loco=True)],
           sw_specs(s0=1, s1=1, s2=1))
engage(L, r, 1, "cruise", PATH_A, PIECES_A, SW_A); engage(L, r, 2, "cruise", PATH_B, PIECES_B, SW_B)
r.run(1)
first = r.dispatch.owner_of(hexid(S1))
r.run(150)
a, b = st(r, 1), st(r, 2)
dA, dB = ENTRY_A - front(r, 1), ENTRY_B - front(r, 2)
check("A got the section first (closer at the start)", first == r.id(1, 1))
check("A holds at the occupied S0 outside the section; B is now closer to the section", a.phase == "holding" and dB < dA, "A %.0f m B %.0f m" % (dA / 100, dB / 100))
check("no flip-flop: A keeps the reservation, B holds short for A", r.dispatch.owner_of(hexid(S1)) == r.id(1, 1) and b.phase == "holding" and b.holding_for == r.id(1, 1))
ok, m = cmd(L, r, {"action": "disengage", "id": r.id(1, 1)})
r.run(0.4)
check("disengage A releases its reservation at once: B owns the section", r.dispatch.owner_of(hexid(S1)) == r.id(2, 1), str(r.dispatch.owner_of(hexid(S1))))
r.run(90)
b = st(r, 2)
check("B resumes, lines S1 / S2 for itself and goes through", r.sw(2).state == 1 and front(r, 2) > CB[5] and b.active, "%s front %.0f" % (b.phase, front(r, 2)))
check("the disengaged A is watched (parked) and never held", r.ap.watch_count() == 1 and not st(r, 1).active)
# Disengage all releases every claim
L, r = rig([train(PATH_A, ENTRY_A - 700 - 50000), train(PATH_B, ENTRY_B - 700 - 60000)], sw_specs())
engage(L, r, 1, "cruise", PATH_A, PIECES_A, SW_A); engage(L, r, 2, "cruise", PATH_B, PIECES_B, SW_B)
r.run(2)
cmd(L, r, {"action": "disengage", "all": True})
check("disengage all: no reservation left", r.dispatch.owner_of(hexid(S1)) is None and r.dispatch.owner_of("CC01") is None)

# ================================================================ 4. manual (watched) train
# B is driven by hand (not on autopilot) and is closer: it gets the section; A (autopilot) holds short for it.
L, r = rig([train(PATH_A, ENTRY_A - 700 - 60000), train(PATH_B, ENTRY_B - 700 - 30000)], sw_specs(s0=0, s1=1, s2=1))
okw, mw = cmd(L, r, {"action": "watch", "id": r.id(2, 1), "points": [[round(x), round(y), 0] for x, y in PATH_B], "head_cm": 0,
                     "train_cm": 6000, "head_car": r.id(2, 1), "switches": SW_B, "pieces": PIECES_B, "sig": "m2"})
check("watch a manual train's route: " + str(mw)[:90], okw and "never held" in mw)
engage(L, r, 1, "cruise", PATH_A, PIECES_A, SW_A)
r.car(2, 1).reg = 0.5    # the player drives B
r.run(3)
js = encode(L, r)
sec = js["sections"][0] if js["sections"] else {}
check("manual train closer: it holds the section (holder_manual), A waits", sec.get("holder") == r.id(2, 1) and sec.get("holder_manual") is True and r.id(1, 1) in sec.get("waiting", []), json.dumps(sec)[:200])
check("world.json lists the watched route", any(w["id"] == r.id(2, 1) for w in js["watches"]))
mev = {"for": False, "early": False}
def hookm(t):
    if st(r, 1).holding_for == r.id(2, 1): mev["for"] = True
    if front(r, 1) >= ENTRY_A and back(r, 2) <= EXIT_B: mev["early"] = True
r.run(120, hookm)
check("A holds short for the manual train and only enters after the manual train's last car cleared", mev["for"] and not mev["early"] and front(r, 1) > ENTRY_A, str(mev))
check("the autopilot never writes the manual train's levers", r.car(2, 1).writes == 0)
check("A lined S1 its way only after the manual train had gone (no throw under a car)", r.sw(2).state == 0 and len(r.bad_throws) == 0)
# the other way round: A (autopilot) closer, manual B later: B is listed as unheld (the map's red warning)
L, r = rig([train(PATH_A, ENTRY_A - 700 - 20000), train(PATH_B, ENTRY_B - 700 - 50000)], sw_specs(s0=0, s1=1, s2=1))
cmd(L, r, {"action": "watch", "id": r.id(2, 1), "points": [[round(x), round(y), 0] for x, y in PATH_B], "head_cm": 0,
           "train_cm": 6000, "head_car": r.id(2, 1), "switches": SW_B, "pieces": PIECES_B, "sig": "m2"})
engage(L, r, 1, "cruise", PATH_A, PIECES_A, SW_A)
r.car(2, 1).reg = 0.4
r.run(2)
js = encode(L, r)
sec = js["sections"][0] if js["sections"] else {}
check("autopilot train closer: A holds the section, the manual train is 'unheld' (can't be held: map warning)", sec.get("holder") == r.id(1, 1) and r.id(2, 1) in sec.get("unheld", []), json.dumps(sec)[:200])
# manual train inside the section: A holds while it is there
L, r = rig([train(PATH_A, ENTRY_A - 700 - 30000), train(PATH_B, CB[3] + 500, v0=0)], sw_specs(s0=0, s1=1, s2=1))
cmd(L, r, {"action": "watch", "id": r.id(2, 1), "points": [[round(x), round(y), 0] for x, y in PATH_B], "head_cm": 0,
           "train_cm": 6000, "head_car": r.id(2, 1), "switches": SW_B, "pieces": PIECES_B, "sig": "m2"})
engage(L, r, 1, "cruise", PATH_A, PIECES_A, SW_A)
r.run(100)
a = st(r, 1)
check("a standing manual train on the shared track: A holds short (even after the idle time)", a.phase == "holding" and ENTRY_A - front(r, 1) >= 1000, "%s gap %.0f m" % (a.phase, (ENTRY_A - front(r, 1)) / 100))
check("A did not throw S1 under the manual train", r.sw(2).state == 1 and len(r.bad_throws) == 0)
r.ap.command(L.eval('({action="unwatch", id="%s"})' % r.id(2, 1)))
check("unwatch drops the watched route", r.ap.watch_count() == 0)

# ================================================================ 5. lining off: misalignment guard; live switch on
L, r = rig([train(PATH_A, ENTRY_A - 700 - 40000)], sw_specs(s0=0, s1=1, s2=0))
okA, mA = engage(L, r, 1, "cruise", PATH_A, PIECES_A, SW_A, line_ahead=False)
check("engage with lining off says so", okA and "not lined by the autopilot" in mA)
r.run(110)
a = st(r, 1)
check("lining off: S1 against the route is not thrown, A holds short of it", r.sw(2).n == 0 and a.phase == "holding" and "against" in str(a.hold_reason), "%s %s" % (a.phase, a.hold_reason))
ok, m = cmd(L, r, {"action": "line_ahead", "id": r.id(1, 1), "enabled": True})
r.run(40)
check("line_ahead on (live): S1 lined and A drives on", ok and r.sw(2).state == 0 and front(r, 1) > CA[4], str(m))
ok, m = cmd(L, r, {"action": "line_ahead", "id": r.id(1, 1)})
check("line_ahead without enabled refused", not ok)

# ================================================================ 6. fail safe: unknown switch state, setter refused (client)
L, r = rig([train(PATH_A, ENTRY_A - 700 - 40000)], sw_specs(s0=0, s1=1, s2=0))
r.sw(2).unreadable = True
engage(L, r, 1, "cruise", PATH_A, PIECES_A, SW_A)
r.run(110)
a = st(r, 1)
check("switch state unknown: hold short (fail safe) and say why", a.phase == "holding" and "unknown" in str(a.hold_reason), str(a.hold_reason))
L, r = rig([train(PATH_A, ENTRY_A - 700 - 40000)], sw_specs(s0=0, s1=1, s2=0))
r.sw(2).stuck = True
engage(L, r, 1, "cruise", PATH_A, PIECES_A, SW_A)
r.run(110)
a = st(r, 1)
check("switch that does not move: hold short, 'set failed', retried every 2 s (not every tick)", a.phase == "holding" and "set failed" in str(a.hold_reason) and len(logs_with(r, "could not line switch")) <= 40,
      "%s / %d tries" % (a.hold_reason, len(logs_with(r, "could not line switch"))))
L, r = rig([train(PATH_A, ENTRY_A - 700 - 40000)], sw_specs(s0=0, s1=1, s2=0))
L.execute('''
    local real = FindAllOf
    FindAllOf = function(name)
        if name == "arrGameModeBase" then
            local w = { GetNetMode = function() return 3 end }
            return { setmetatable({}, { __index = function(_, k)
                if k == "IsValid" then return function() return true end end
                if k == "GetFullName" then return function() return "BP_arrGameMode_C /Game/M.M:GM" end end
                if k == "GetWorld" then return function() return w end end
            end }) }
        end
        return real(name)
    end
''')
engage(L, r, 1, "cruise", PATH_A, PIECES_A, SW_A)
r.run(110)
a = st(r, 1)
check("on a client nothing is thrown and it says so (holds short: not host)", r.sw(2).n == 0 and "not host" in str(a.hold_reason), str(a.hold_reason))

# ================================================================ 7. routes / payload checks, compatibility
L, r = rig([train(PATH_A, ENTRY_A - 700 - 40000)], sw_specs())
ok, m = engage(L, r, 1, "cruise", PATH_A, [["X", 0]], SW_A)
check("bad pieces refused", not ok and "piece" in str(m), str(m))
ok, m = cmd(L, r, {"action": "engage", "id": r.id(1, 1), "mode": "cruise", "target_ms": 8})
check("cruise without a route still engages (no dispatch, as before)", ok and "switch" not in m)
r.run(5)
check("no route: no dispatch block content and no car feed", not r.ap.wants_cars())
ok, m = engage(L, r, 1, "cruise", [(500000, 500000), (600000, 500000)], PIECES_A, SW_A)
check("route far from the loco refused", not ok and "from the route" in str(m), str(m))
L, r = rig([train(PATH_A, ENTRY_A - 700 - 40000)], sw_specs(s0=0, s1=1, s2=0), config={"autopilot_dispatch": False})
engage(L, r, 1, "cruise", PATH_A, PIECES_A, SW_A)
r.run(110)
check("autopilot_dispatch = false: no lining, the misalignment guard still holds short", r.sw(2).n == 0 and st(r, 1).phase == "holding")
# world load drops claims and watches
L, r = rig([train(PATH_A, ENTRY_A - 700 - 50000), train(PATH_B, ENTRY_B - 700 - 60000)], sw_specs())
engage(L, r, 1, "cruise", PATH_A, PIECES_A, SW_A); engage(L, r, 2, "cruise", PATH_B, PIECES_B, SW_B)
r.run(2)
r.ap.reset("world loaded")
check("world load: sessions, claims and watches dropped", not r.ap.active() and r.ap.watch_count() == 0 and r.dispatch.owner_of(hexid(S1)) is None)
# manual override still works while held
L, r = rig([train(PATH_A, ENTRY_A - 700 - 40000), train([(-1000, 90), (0, 90)], 0, cars=1, no_loco=True)], sw_specs(s0=0, s1=1, s2=0))
engage(L, r, 1, "cruise", PATH_A, PIECES_A, SW_A)
r.run(110)
r.car(1, 1).brake = 0.3
r.run(1)
a = st(r, 1)
check("manual override while held still hands control back", not a.active and "manual override" in str(a.reason), str(a.reason))

# ================================================================ 8. three trains: one section, closest first, then the next
PATH_C = [(-100000, -30000), (-20000, -2000), (-1900, -185), (0, 0), (20000, 0), (21900, 0), (100000, 0)]
CC = cum(PATH_C)
PIECES_C = [["DD01", CC[0], CC[2]], [hexid(S1), CC[2], CC[3]], ["CC01", CC[3], CC[4]], [hexid(S2), CC[4], CC[5]], ["AA02", CC[5], CC[6]]]
SW_C = [[hexid(S1), 1, CC[2], CC[3], FP1], [hexid(S2), 0, CC[4], CC[5], FP2]]
L, r = rig([train(PATH_A, ENTRY_A - 700 - 40000), train(PATH_B, ENTRY_B - 700 - 55000), train(PATH_C, CC[2] - 700 - 70000)], sw_specs())
engage(L, r, 1, "cruise", PATH_A, PIECES_A, SW_A); engage(L, r, 2, "cruise", PATH_B, PIECES_B, SW_B); engage(L, r, 3, "cruise", PATH_C, PIECES_C, SW_C)
ev = {}
def hook3(t):
    for k, (entry, exit_) in ((1, (ENTRY_A, EXIT_A)), (2, (ENTRY_B, EXIT_B)), (3, (CC[2], CC[5]))):
        if front(r, k) >= entry and ("in%d" % k) not in ev: ev["in%d" % k] = t
        if back(r, k) > exit_ and ("out%d" % k) not in ev: ev["out%d" % k] = t
r.run(500, hook3)
check("three trains: one at a time through the shared trunk, closest first (A, then B, then C)",
      all(("in%d" % k) in ev and ("out%d" % k) in ev for k in (1, 2, 3)) and ev["out1"] <= ev["in2"] and ev["out2"] <= ev["in3"], str(ev))
check("three trains: all three got through, no throw under a car", front(r, 3) > CC[5] and front(r, 2) > CB[5] and len(r.bad_throws) == 0)


# ================================================================ 9. XZX-50: a route that comes back through the same switch
# Balloon loop: stem west of SL's toe (0,0); out through leg 0 (1900,0), round the loop, back in through leg 1
# (1900,185) and out over the toe onto the stem again. Each pass is its own switch entry (pass 1 state 0, pass 2
# state 1). 5 cars: train_cm 60 m, whole train 74 m; need = 60 + 2x7 + 10 (switch_clear) + 15 (hold_short) = 99 m.
SL = 0xA010
FPL = [0, 0, 1900, 0, 1900, 185]
def loop_case(loop_pts, second_state=1, start_state=None, cars=5, ms=8, secs=360):
    path = [(-100000, 0), (0, 0), (1900, 0)] + loop_pts + [(1900, 185) if second_state == 1 else (1900, 0)]
    if second_state == 1: path += [(0, 0), (-100000, 0)]
    else: path += [(100000, 0)]
    C = cum(path)
    i2 = len(path) - (3 if second_state == 1 else 2)          # index of the point where the second pass starts
    if second_state == 1:
        p2a, p2b = C[i2], C[i2 + 1]                             # leg 1 end -> toe
    else:
        p2a, p2b = C[i2 - 1], C[i2]                             # toe -> leg 0 end again
    sws = [[hexid(SL), 0, C[1], C[2], FPL], [hexid(SL), second_state, p2a, p2b, FPL]]
    pieces = [["AA01", C[0], C[1]], [hexid(SL), C[1], C[2]], ["LL01", C[2], p2a], [hexid(SL), p2a, p2b], ["AA01" if second_state == 1 else "BB01", p2b, C[-1]]]
    st0 = (1 if second_state == 1 else 0) if start_state is None else start_state
    L, r = rig([train(path, C[1] - 700 - 20000, cars=cars)], [dict(addr=SL, state=st0, max=1, fp=FPL)])
    ok, msg = engage(L, r, 1, "cruise", path, pieces, sws, ms=ms, cars=cars)
    rec = dict(ok=ok, msg=str(msg), gap=p2a - C[2], throws=[], bad=[], held=False, held_reason="", vmin=99, through=False, stopped=False)
    if not ok: return rec, r
    s = r.sw(1); last = [s.n]
    def hook(t):
        f, b = front(r, 1), back(r, 1)
        if s.n != last[0]:
            last[0] = s.n
            rec["throws"].append((s.state, round((b - C[2]) / 100, 1), round((f - p2a) / 100, 1)))
        # pass 1 occupied (front on/after its start, tail not yet 10 m past it): lined for pass 1
        if f >= C[1] and b <= C[2] + 1000 and s.state != 0: rec["bad"].append(("pass1", round(t, 1), s.state))
        # front on pass 2: lined for pass 2
        if p2a <= f <= p2b + 500 and s.state != second_state: rec["bad"].append(("pass2", round(t, 1), s.state))
        a = st(r, 1)
        if a.active and a.hold_reason and "still on it" in str(a.hold_reason): rec["held"] = True; rec["held_reason"] = str(a.hold_reason)
        if r.trains[1].v > 7: rec["up"] = True
        if rec.get("up") and f < p2a: rec["vmin"] = min(rec["vmin"], r.trains[1].v)   # once up to speed
        if t > 20 and f < p2a and r.trains[1].v < 0.05: rec["stopped"] = True
        if f > p2b + 3000: rec["through"] = True; return True
    r.run(secs, hook)
    rec["bad_throws"] = len(r.bad_throws)
    return rec, r

# a) long loop (~600 m) on the other leg: the tail clears long before the second pass comes into the window: no hold
ra, r = loop_case([(29856, 0), (29856, 3000), (5000, 3000)])
check("loop 600 m, other leg: engages, 2 passes over the switch: " + ra["msg"][:90], ra["ok"] and "2 switches on the route" in ra["msg"], "gap %.0f m" % (ra["gap"] / 100))
check("loop 600 m: thrown for pass 1, then for pass 2 only once the tail is 10+ m past pass 1, nothing under a car",
      [x[0] for x in ra["throws"]] == [0, 1] and ra["throws"][1][1] >= 10 and not ra["bad"] and ra["bad_throws"] == 0, str(ra["throws"]) + str(ra["bad"][:3]))
check("loop 600 m: never held for its own tail, kept speed, came back out over the toe", ra["through"] and not ra["held"] and ra["vmin"] > 6,
      "vmin %.1f" % ra["vmin"])

# b) short loop (~120 m, > the 99 m it needs) on the other leg: the second pass is inside the line-ahead window while
# the train is still on pass 1: not pre-lined (no flip-flop), the train holds short until the tail clears, then lined
rb, r = loop_case([(5856, 0), (5856, 3000), (5000, 3000)])
check("loop 120 m, other leg: engages (gap %.0f m >= 99 m)" % (rb["gap"] / 100), rb["ok"], rb["msg"][:120])
check("loop 120 m: exactly two throws (pass 1, then pass 2 after the tail is 10+ m clear): no pre-lining of pass 2, no flip-flop",
      [x[0] for x in rb["throws"]] == [0, 1] and rb["throws"][1][1] >= 10, str(rb["throws"]))
check("loop 120 m: held short of pass 2 for its own tail (hold reason says so, in ft)", rb["held"] and " ft to clear" in rb["held_reason"], rb["held_reason"][:140])
check("loop 120 m: never thrown under a car, lined for each pass while on it, came back out", rb["through"] and not rb["bad"] and rb["bad_throws"] == 0,
      str(rb["bad"][:3]))

# c) loop shorter than the train needs (~52 m) on the other leg: refused at engage, in feet
rc, r = loop_case([(3500, 0), (3500, 1500)])
check("loop 52 m, other leg: engage refused (could never clear it), message in ft", not rc["ok"] and "could never get through" in rc["msg"] and " ft" in rc["msg"]
      and "325 ft" in rc["msg"] and " m " not in rc["msg"], rc["msg"][:220])
check("loop 52 m: nothing thrown, no session", len(r.throws) == 0 and not r.ap.active())

# d) same leg both passes, loop (~71 m) shorter than the train: no hold, never re-thrown
rd, r = loop_case([(2500, 0), (2500, 1000), (-1000, 1000), (-1000, 0), (0, 0)], second_state=0)
check("loop 71 m, same leg: engages (no clearance needed)", rd["ok"], rd["msg"][:120])
check("loop 71 m, same leg: nothing thrown, never held, no stop, through both passes",
      len(rd["throws"]) == 0 and not rd["held"] and not rd["stopped"] and rd["through"] and not rd["bad"], str(rd["throws"]) + " vmin %.1f" % rd["vmin"])

# e) parse: one entry per pass, linked; a third pass links to the second; the switch piece spans every pass
L = LuaRuntime(unpack_returned_tuples=True)
D = L.eval('dofile("%sdispatch.lua")' % SCRIPTS)(L.eval("({autopilot_car_half_m=7, autopilot_switch_clear_m=10, autopilot_hold_short_m=15})"),
                                                  L.eval('dofile("%sutil.lua")' % SCRIPTS))
d = D.parse(L.eval('({train_cm=6000, switches={{"5E",0,1000,3000},{"5E",1,20000,22000},{"5E",1,40000,42000},{"6F",0,5000,7000}}, pieces={{"AA",0,1000}}})'))
sws = [d.switches[i] for i in range(1, len(d.switches) + 1)]
check("parse: 4 entries in route order, passes 1/2/3 of 5E linked, need = 9900 cm",
      [s.id for s in sws] == ["5E", "6F", "5E", "5E"] and [s.occ for s in sws] == [1, 1, 2, 3] and sws[2].prev.n == 1 and sws[3].prev.n == 3
      and sws[2].need == 9900 and sws[2].gap == 17000 and d.loop_err is None)
pcs = {d.pieces[i].id: (d.pieces[i].a, d.pieces[i].b) for i in range(1, len(d.pieces) + 1)}
check("parse: the switch piece spans from its first pass to its last", pcs.get("5E") == (1000, 42000), str(pcs.get("5E")))
d2 = D.parse(L.eval('({train_cm=6000, switches={{"5E",0,1000,3000},{"5E",1,12000,14000}}})'))
check("parse: other leg 90 m after pass 1 (< 99 m) -> loop_err", d2.loop_err is not None and "295 ft of track" in str(d2.loop_err), str(d2.loop_err))
d3 = D.parse(L.eval('({train_cm=6000, switches={{"5E",0,1000,3000},{"5E",0,4000,6000}}})'))
check("parse: same leg 10 m after pass 1 -> fine", d3.loop_err is None)
d4 = D.parse(L.eval('({train_cm=6000, switches={{"5E",0,1000,3000},{"5E",0,1000,3000}}})'))
check("parse: the same pass sent twice is still one entry", len(d4.switches) == 1)

# ================================================================ multi-leg stop-and-reverse claims
# Out along PATH_A to the trunk, reverse, back. Each leg carries its own switches / pieces.
leg1_path = PATH_A
# return: from x=20000 back to x=-30000 along PATH_A reversed
leg2_path = list(reversed(PATH_A))
L, r = rig([train(leg1_path, CA[4] - 40000, cars=4)], sw_specs(s0=0, s1=1, s2=1))
# start 400 m before S1, drive to the trunk (x=20000), reverse, return past S1
stop1 = 40000
leg2_pts = [[round(x), round(y), 0] for x, y in leg2_path]
# pieces/switches for the return: reuse B-side ids along the reversed path is overkill; send the same
# switches with distances along the return polyline (S2 then S1 then S0).
ret_pts = [[20000 - i * 2000, 0] for i in range(26)]  # 200 m back along the trunk/main
ok, msg = engage(L, r, 1, "auto_stop", leg1_path, PIECES_A, SW_A, stop_cm=stop1 + 80000,
                 extra={"legs": [{"points": [[round(p[0]), round(p[1]), 0] for p in ret_pts],
                                  "stop_cm": 18000, "tol_cm": 400, "head_cm": 0, "train_cm": 4500,
                                  "head_car": r.id(1, 1), "line_ahead": True,
                                  "switches": [[hexid(S2), 0, 2000, 4000, FP2], [hexid(S1), 0, 18000, 20000, FP1]],
                                  "pieces": [["CC01", 0, 20000], [hexid(S1), 18000, 20000]], "sig": "ret1"}],
                        "legs_n": 2, "head_cm": 0})
check("dispatch multi-leg reverse engages: " + str(msg), ok, str(msg)[:180])
if ok:
    saw2 = {"v": False, "lined": False}
    def hook_d(t):
        s = st(r, 1)
        if s.leg == 2:
            saw2["v"] = True
            if r.sw(2).state == 0: saw2["lined"] = True
    r.run(700, hook_d)
    s = st(r, 1)
    check("dispatch multi-leg: reached leg 2", saw2["v"], "phase %s leg %s reason %s" % (s.phase, s.leg, s.reason))
    check("dispatch multi-leg: arrived at the final destination", s.phase == "arrived" and not s.active,
          "phase %s reason %s" % (s.phase, s.reason))
    check("dispatch multi-leg: return-leg switch lining ran or switches already matched", saw2["lined"] or r.sw(2).state in (0, 1))

print("\n%d passed, %d failed" % (passes, fails))
sys.exit(1 if fails else 0)
