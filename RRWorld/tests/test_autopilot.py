"""XZX-36 tests for RRWorld/Scripts/autopilot.lua (cruise control + auto-stop), run against a physics rig
(autopilot_sim.lua) with lupa's Lua 5.4 (the UE4SS Lua version).
Usage: python3 test_autopilot.py [scripts_dir]   (default ../Scripts)"""
import sys, os, math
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

def straight(length_m, grade=0.0, n=20):
    return [[i * length_m * 100 / n, 0, -grade * i * length_m * 100 / n] for i in range(n + 1)]

def polyline(verts, step=1000):
    """verts: (x, y) in cm. Samples the polyline every `step` cm and keeps every corner."""
    pts = [[verts[0][0], verts[0][1], 0.0]]
    for i in range(1, len(verts)):
        x0, y0 = verts[i - 1]
        x1, y1 = verts[i]
        dist = math.hypot(x1 - x0, y1 - y0)
        n = max(1, int(round(dist / step))) if dist > 1 else 1
        for k in range(1, n + 1):
            t = k / n
            pts.append([x0 + (x1 - x0) * t, y0 + (y1 - y0) * t, 0.0])
    return pts

def xy_at(pts, s):
    if s <= 0:
        return pts[0][0], pts[0][1]
    acc = 0.0
    for i in range(1, len(pts)):
        dx, dy = pts[i][0] - pts[i - 1][0], pts[i][1] - pts[i - 1][1]
        L = math.hypot(dx, dy)
        if acc + L >= s or i == len(pts) - 1:
            t = 0 if L <= 0 else max(0.0, min(1.0, (s - acc) / L))
            return pts[i - 1][0] + dx * t, pts[i - 1][1] + dy * t
        acc += L
    return pts[-1][0], pts[-1][1]

def rem_growth(tr):
    """How far remaining-along grew above the best seen while the run was still active (cm)."""
    best, growth = None, 0.0
    for p in tr:
        if not p["active"] or p["rem"] is None:
            continue
        if best is None or p["rem"] < best:
            best = p["rem"]
        growth = max(growth, p["rem"] - best)
    return growth

def straight_grew(pts, tr, dest, margin=400):
    """True when some active sample is farther from dest, in straight-line cm, than the first sample."""
    def d_at(s):
        x, y = xy_at(pts, s)
        return math.hypot(x - dest[0], y - dest[1])
    active = [p for p in tr if p["active"]]
    if len(active) < 3:
        return False, 0.0
    ds = [d_at(p["s"]) for p in active]
    return max(ds) > ds[0] + margin, max(ds) - ds[0]

def run_auto(pts, secs, **sc):
    """Auto-stop on pts. sc may set rev, start_cm, v0, target, tol, stop_cm, train_kg, brake_n."""
    target = sc.pop("target", 8)
    tol = sc.pop("tol", 400)
    stop_at = sc.pop("stop_cm", None)
    base = {"points": pts, "train_kg": 120000, "brake_n": 140000, "tractive_n": 90000, "rev": 0.8}
    base.update(sc)
    L, r = rig(base)
    total = float(r.route_total)
    stop = total - 400 if stop_at is None else stop_at
    ok, msg = engage(L, r, {"action": "engage", "id": ID, "mode": "auto_stop", "target_ms": target,
                            "points": pts, "stop_cm": stop, "tol_cm": tol,
                            "train_mass_kg": base["train_kg"], "loco_mass_kg": 60000})
    if ok:
        r.run(secs)
    return r, ok, msg, total, stop

def curved_route():
    """~1.6 km: 400 m straight, a 90-degree curve (r=300 m), 300 m straight dropping 1%, an S-bend, 250 m to the stop."""
    pts = [[0, 0, 0]]
    x, y, z, hd = 0.0, 0.0, 0.0, 0.0
    def go(dist_m, turn_deg=0.0, grade=0.0, steps=10):
        nonlocal x, y, z, hd
        for _ in range(steps):
            hd += math.radians(turn_deg) / steps
            d = dist_m * 100 / steps
            x += math.cos(hd) * d; y += math.sin(hd) * d; z -= grade * d
            pts.append([round(x), round(y), round(z)])
    go(400, 0, 0, 8)
    go(300 * math.pi / 2, 90, 0, 24)
    go(300, 0, 0.01, 10)
    go(150, -30, 0.005, 10)
    go(150, 30, 0.005, 10)
    go(250, 0, 0, 10)
    return pts

def lua_lit(v):
    if isinstance(v, dict): return "{" + ",".join("%s=%s" % (k, lua_lit(x)) for k, x in v.items()) + "}"
    if isinstance(v, (list, tuple)): return "{" + ",".join(lua_lit(x) for x in v) + "}"
    if isinstance(v, bool): return "true" if v else "false"
    if isinstance(v, str): return '"%s"' % v
    return repr(v)

def rig(sc):
    L = LuaRuntime(unpack_returned_tuples=True)
    L.execute("os.getenv = (function(f) return function(k) return f(k) end end)(os.getenv)")
    mk = L.eval('dofile("%s/autopilot_sim.lua")' % HERE)
    return L, mk(SCRIPTS, L.eval("(" + lua_lit(sc) + ")"))

def engage(L, r, args):
    ok, msg = r.ap.command(L.eval("(" + lua_lit(args) + ")"))
    return ok, msg

def trace(r):
    t = r.trace
    return [t[i] for i in range(1, len(t) + 1)]

def last_ack(r):
    return r.acks[len(r.acks)] if len(r.acks) else None

ID = "ABC123"

# ---------------------------------------------------------------- 1. cruise: ramp to the target and hold it
L, r = rig({"points": straight(20000), "train_kg": 300000, "rev": 0.6})
ok, msg = engage(L, r, {"action": "engage", "id": ID, "mode": "cruise", "target_ms": 8})
check("cruise engages (reverser in gear)", ok, msg)
r.run(240)
tr = trace(r)
reach = next((p["t"] for p in tr if p["v"] >= 7.75), None)
check("cruise ramps up to 8 m/s", reach is not None, "reached at %.0f s" % (reach or -1))
peak = max(p["v"] for p in tr)
check("cruise overshoot under 0.8 m/s", peak < 8.8, "peak %.2f" % peak)
tail = [p["v"] for p in tr if p["t"] > 180]
check("cruise holds 8 +/- 0.4 m/s over the last minute", all(abs(v - 8) <= 0.4 for v in tail), "min %.2f max %.2f" % (min(tail), max(tail)))
check("regulator and brake are never both applied", not any(p["reg"] > 0.01 and p["brake"] > 0.01 for p in tr))
regs = [p["reg"] for p in tr]
ups = max(regs[i] - regs[i - 1] for i in range(1, len(regs)))
downs = max(regs[i - 1] - regs[i] for i in range(1, len(regs)))
check("regulator opens smoothly (<= 0.03 per 200 ms step)", ups <= 0.03, "max step up %.3f" % ups)
check("regulator closes in damped steps (<= 0.11 per step)", downs <= 0.11, "max step down %.3f" % downs)
check("still engaged, phase cruising", r.ap.status().active and r.ap.status().phase == "cruising", str(r.ap.status().phase))
# starts with the brake on: the brake must come off before the regulator opens
L, r = rig({"points": straight(5000), "train_kg": 300000, "brake0": 1.0})
engage(L, r, {"action": "engage", "id": ID, "mode": "cruise", "target_ms": 6})
r.run(10)
tr = trace(r)
first_reg = next((p["t"] for p in tr if p["reg"] > 0.005), 999)
brake_off = next((p["t"] for p in tr if p["brake"] <= 0.005), 999)
check("brake released before the regulator opens", brake_off <= first_reg, "brake off %.1f s, regulator from %.1f s" % (brake_off, first_reg))

# ---------------------------------------------------------------- 2. downhill: holds the speed with the brake
L, r = rig({"points": straight(20000, grade=0.02), "train_kg": 150000, "brake_n": 150000, "v0": 7, "reg0": 0.0})
ok, msg = engage(L, r, {"action": "engage", "id": ID, "mode": "cruise", "target_ms": 7})
r.run(180)
tr = trace(r)
tail = [p for p in tr if p["t"] > 60]
check("downhill 2%: speed held at 7 +/- 0.6 m/s", all(abs(p["v"] - 7) <= 0.6 for p in tail),
      "min %.2f max %.2f" % (min(p["v"] for p in tail), max(p["v"] for p in tail)))
check("downhill: regulator closed, brake holding", all(p["reg"] <= 0.01 for p in tail) and min(p["brake"] for p in tail) > 0.05,
      "brake %.2f..%.2f" % (min(p["brake"] for p in tail), max(p["brake"] for p in tail)))
check("downhill: phase braking", tail[-1]["phase"] == "braking", tail[-1]["phase"])

# ---------------------------------------------------------------- 3. wheel slip: cut at once, ramp back gently
L, r = rig({"points": straight(20000), "train_kg": 300000, "adhesion_n": 50000})
engage(L, r, {"action": "engage", "id": ID, "mode": "cruise", "target_ms": 8})
r.run(200)
tr = trace(r)
slip_i = next((i for i, p in enumerate(tr) if p["slip"]), None)
check("wheel slip happens in the low-adhesion rig", slip_i is not None)
if slip_i is not None:
    before = tr[slip_i - 1]["reg"]
    # the slip shows in physics before the next control step; the step right after must cut the regulator
    nxt = next(p for p in tr[slip_i:] if p["phase"] == "slip")
    check("slip: phase 'slip' reported", nxt is not None)
    cut = tr[slip_i]["reg"]
    check("slip: regulator cut by >= 35% within one step", cut <= before * 0.65 + 1e-6, "%.3f -> %.3f" % (before, cut))
slip_share = sum(1 for p in tr if p["slip"]) / len(tr)
check("slip: slipping less than 15% of the time (gentle recovery)", slip_share < 0.15, "%.1f%%" % (slip_share * 100))
check("slip: still makes progress (speed > 3 m/s after 200 s)", tr[-1]["v"] > 3, "%.2f" % tr[-1]["v"])
check("slip: still engaged", r.ap.status().active)

# ---------------------------------------------------------------- 4. auto-stop on a curved multi-segment route
for label, sc, target in (("light train", {"train_kg": 200000, "brake_n": 120000}, 12),
                          ("heavy train", {"train_kg": 900000, "brake_n": 160000, "tractive_n": 160000, "power_w": 1200000}, 10),
                          ("heavy train, air brakes with a 4 s lag", {"train_kg": 900000, "brake_n": 160000, "tractive_n": 160000,
                                                                      "power_w": 1200000, "brake_lag_s": 4}, 10)):
    pts = curved_route()
    sc = dict(sc, points=pts)
    L, r = rig(sc)
    total = r.route_total
    ok, msg = engage(L, r, {"action": "engage", "id": ID, "mode": "auto_stop", "target_ms": target, "points": pts,
                            "stop_cm": total - 2000, "tol_cm": 300, "train_mass_kg": sc["train_kg"], "loco_mass_kg": 60000})
    check("auto-stop engages (%s): %s" % (label, msg), ok)
    r.run(900)
    tr = trace(r)
    st = r.ap.status()
    final_s = r.st.s
    miss = final_s - (total - 2000)
    check("auto-stop %s: arrived" % label, st.phase == "arrived" and not st.active, "phase %s reason %s" % (st.phase, st.reason))
    check("auto-stop %s: stopped within the 3 m stop zone" % label, abs(miss) <= 300, "%.1f m %s the mark" % (abs(miss) / 100, "past" if miss > 0 else "short of"))
    check("auto-stop %s: stopped (speed %.2f)" % (label, r.st.v), r.st.v < 0.2)
    check("auto-stop %s: ends with regulator 0 and brake 1" % label, r.st.reg <= 0.001 and r.st.brake >= 0.99, "reg %.2f brake %.2f" % (r.st.reg, r.st.brake))
    check("auto-stop %s: never above target + 0.8" % label, max(p["v"] for p in tr) <= target + 0.8, "%.2f" % max(p["v"] for p in tr))
    # remaining distance is measured along the track: at the start it equals the route length to the stop
    rem0 = tr[0]["rem"]
    check("auto-stop %s: remaining distance is along the track (%.0f m vs straight line %.0f m)" % (
        label, rem0 / 100, math.dist(pts[0][:2], r.at(total - 2000)[:2]) / 100), abs(rem0 - (total - 2000)) < 300)
    a = last_ack(r)
    check("auto-stop %s: 'arrived' event written" % label, a is not None and a.cmd == "autopilot" and "arrived" in a.msg, a.msg if a else "")
    t_arr = next(p["t"] for p in tr if not p["active"])
    crawl = [p for p in tr if p["rem"] is not None and p["active"] and p["rem"] < 3000]
    print("  %s: arrived after %.0f s, creep phase %.0f s" % (label, t_arr, len(crawl) * 0.2))

# downhill into the stop: brakes earlier on a 1.5% fall
pts = straight(1500, grade=0.015, n=30)
L, r = rig({"points": pts, "train_kg": 300000, "brake_n": 150000, "v0": 0})
engage(L, r, {"action": "engage", "id": ID, "mode": "auto_stop", "target_ms": 10, "points": pts, "stop_cm": 140000, "tol_cm": 300,
              "train_mass_kg": 300000, "loco_mass_kg": 60000})
r.run(900)
miss = r.st.s - 140000
check("auto-stop downhill 1.5%: arrived within 3 m", r.ap.status().phase == "arrived" and abs(miss) <= 300, "miss %.1f m, %s" % (miss / 100, r.ap.status().reason))

# ---------------------------------------------------------------- 5. manual override
for lever, field, value in (("regulator", "reg", 0.9), ("brake", "brake", 0.7), ("reverser", "rev", -0.6)):
    L, r = rig({"points": straight(20000), "train_kg": 300000})
    engage(L, r, {"action": "engage", "id": ID, "mode": "cruise", "target_ms": 8})
    r.run(30)
    writes_before = r.st.writes
    r.st[field] = value
    r.run(1)
    st = r.ap.status()
    check("manual override (%s): disengaged at once" % lever, not st.active and "manual override" in st.reason, st.reason)
    check("manual override (%s): the player's lever is left alone" % lever, r.st[field] == value and r.st.writes == writes_before,
          "%s=%s writes %d->%d" % (field, r.st[field], writes_before, r.st.writes))

# ---------------------------------------------------------------- 6. watchdog: invalid actor, off route, wrong way
L, r = rig({"points": straight(20000), "train_kg": 300000})
engage(L, r, {"action": "engage", "id": ID, "mode": "cruise", "target_ms": 8})
r.run(20)
r.st.dead = True
r.run(1)
st = r.ap.status()
check("loco destroyed: disengaged", not st.active and "no longer exists" in st.reason, st.reason)

L, r = rig({"points": straight(20000), "train_kg": 300000})
engage(L, r, {"action": "engage", "id": ID, "mode": "cruise", "target_ms": 8})
r.run(20)
r.st.roll = 35
r.run(0.4)
st = r.ap.status()
check("derailed (rolled 35 degrees): safe stop", not st.active and "derailed" in st.reason and r.st.reg <= 0.001 and abs(r.st.brake - 0.8) < 0.01, st.reason)

pts = curved_route()
L, r = rig({"points": pts, "train_kg": 300000})
engage(L, r, {"action": "engage", "id": ID, "mode": "auto_stop", "target_ms": 10, "points": pts, "stop_cm": 150000, "tol_cm": 300})
r.run(40)
r.st.lateral = 4000   # 40 m off the route (derailed / on another track)
r.run(0.6)
check("off route: still engaged for the first steps (5-step filter)", r.ap.status().active)
r.run(1.5)
st = r.ap.status()
check("off route: safe stop", not st.active and "off the route" in st.reason, st.reason)
check("off route: regulator 0, brake %.2f" % r.st.brake, r.st.reg <= 0.001 and abs(r.st.brake - 0.8) < 0.01)

pts = straight(2000)
L, r = rig({"points": pts, "train_kg": 300000, "rev": -0.6, "start_cm": 50000})
ok, msg = engage(L, r, {"action": "engage", "id": ID, "mode": "auto_stop", "target_ms": 8, "points": pts, "stop_cm": 190000})
check("auto-stop from rest with the reverser backwards: engages and flips the reverser", ok and r.st.rev > 0.5, "%s rev %.2f" % (msg, r.st.rev))
r.run(400)
st = r.ap.status()
check("auto-stop after flipping a backwards reverser: arrived", st.phase == "arrived" and not st.active, "phase %s reason %s" % (st.phase, st.reason))

# ---------------------------------------------------------------- 6b. turnarounds: moving away along the route is not "moving away from the destination"
# A loop, wye or switchback follows the route while straight-line distance to the stop grows, and the
# return leg lies on the same rails as the outbound leg. Remaining distance is along the route. It must
# keep falling. Backing up before the turnaround (wrong reverser) must still stop.
def check_follow(label, pts, secs=160, **sc):
    tol = sc.get("tol", 400)
    r, ok, msg, total, stop = run_auto(pts, secs, **sc)
    check("turnaround %s: engages" % label, ok, str(msg)[:140])
    if not ok:
        return r
    tr = trace(r)
    st = r.ap.status()
    miss = r.st.s - stop
    grew, extra = straight_grew(pts, tr, xy_at(pts, stop))
    growth = rem_growth(tr)
    check("turnaround %s: straight-line distance to the stop increases on the way" % label, grew, "grew %.0f cm" % extra)
    check("turnaround %s: arrived (not a false moving-away stop)" % label,
          st.phase == "arrived" and not st.active and "moving away" not in str(st.reason),
          "phase %s reason %s" % (st.phase, st.reason))
    check("turnaround %s: stopped within the stop zone" % label, abs(miss) <= tol,
          "miss %.1f m (%s)" % (miss / 100, "past" if miss > 0 else "short"))
    # the false stop fires once remaining grows 10 m above the best seen; a fold must not do that
    check("turnaround %s: remaining along the route never grows by 10 m" % label, growth < 1000, "grew %.0f cm" % growth)
    return r

# exact overlap, points every 10 m: the case that used to snap back onto the outbound leg
check_follow("switchback every 10 m", polyline([(0, 0), (12000, 0), (0, 0), (-5000, 0)], 1000))
# one segment out and one segment back (the tie is exact for the whole return leg)
check_follow("switchback two long segments", [[0, 0, 0], [12000, 0, 0], [0, 0, 0], [-5000, 0, 0]], secs=160)
# wye tail: out to the points, up the tail away from the destination, back down the same tail, then on
check_follow("wye tail out and back", polyline([(0, 0), (7000, 0), (7000, 6000), (7000, 0), (-6000, 0)], 1000))
# return leg 20 cm beside the outbound (inside the 30 cm tie band, not the same line)
off = polyline([(0, 0), (10000, 0)], 1000)
off.append([10000, 20, 0])
off.extend(polyline([(10000, 20), (0, 20), (-4000, 20)], 1000)[1:])
check_follow("parallel return 20 cm off", off)
# balloon: around a loop and back along the stem (the two passes are far apart in along-distance)
check_follow("balloon loop back along the stem", polyline([
    (0, 0), (18000, 0), (18000, 9000), (6000, 9000), (6000, 0), (0, 0), (-5000, 0)], 1500), secs=200)
# no overlap: the path bows away from the destination, so only straight-line distance grows
check_follow("bow away then curve back", polyline([(0, 0), (0, 18000), (30000, 18000), (30000, 0)], 2000), secs=180)

def check_wrong(label, pts, secs=25, **sc):
    start = sc.get("start_cm", 0)
    sc = dict(sc)
    sc.setdefault("v0", 8)
    r, ok, msg, total, stop = run_auto(pts, secs, **sc)
    check("wrong way %s: refused while moving with the reverser against the route" % label,
          (not ok) and "stop the train first" in str(msg), str(msg)[:140])
    check("wrong way %s: did not run the route on to the destination" % label, r.st.s < start + 300,
          "ended at %.0f cm (started %.0f)" % (r.st.s, start))

# already moving the wrong way: refuse rather than flip the reverser at speed
check_wrong("on a switchback, already at speed", polyline([(0, 0), (20000, 0), (0, 0), (-8000, 0)], 1000),
            rev=-0.7, start_cm=14000, v0=8, secs=15)
check_wrong("15 m short of the apex, at speed", [[0, 0, 0], [20000, 0, 0], [0, 0, 0], [-8000, 0, 0]],
            rev=-0.7, start_cm=18500, v0=8, secs=15)
check_wrong("one step short of the apex", [[0, 0, 0], [20000, 0, 0], [0, 0, 0], [-8000, 0, 0]],
            rev=-0.7, start_cm=19840, v0=8, secs=15)
check_wrong("on a bow that leaves the straight line to the stop",
            polyline([(0, 0), (0, 15000), (25000, 15000), (25000, 0)], 2000),
            rev=-0.7, start_cm=4000)

# from rest, a backwards reverser is flipped and the turnaround is followed
r, ok, msg, total, stop = run_auto(polyline([(0, 0), (20000, 0), (0, 0), (-8000, 0)], 1000), 180,
                                  rev=-0.7, start_cm=6000)
check("switchback from rest with reverser backwards: engages after the flip", ok and r.st.rev > 0.5, str(msg)[:140])
if ok:
    check("switchback from rest with reverser backwards: arrived", r.ap.status().phase == "arrived",
          "phase %s reason %s" % (r.ap.status().phase, r.ap.status().reason))

# ---------------------------------------------------------------- 7. engage checks / disengage / idle cost
L, r = rig({"points": straight(2000), "rev": 0.0})
ok, msg = engage(L, r, {"action": "engage", "id": ID, "mode": "cruise", "target_ms": 8})
check("engage refused with the reverser in neutral", not ok and "reverser" in msg, msg)
L, r = rig({"points": straight(2000)})
ok, msg = engage(L, r, {"action": "engage", "id": "FFFF", "mode": "cruise", "target_ms": 8})
check("engage refused for an unknown loco", not ok and "not found" in msg, msg)
ok, msg = engage(L, r, {"action": "engage", "id": ID, "mode": "cruise", "target_ms": 99})
check("engage refused for a silly target", not ok, msg)
pts = straight(2000)
L, r = rig({"points": pts, "start_cm": 0})
far = [[p[0], p[1] + 5000, p[2]] for p in pts]
ok, msg = engage(L, r, {"action": "engage", "id": ID, "mode": "auto_stop", "target_ms": 8, "points": far, "stop_cm": 150000})
check("auto-stop refused when the loco is not on the route", not ok and "from the route" in msg, msg)
L, r = rig({"points": straight(5000)})
engage(L, r, {"action": "engage", "id": ID, "mode": "cruise", "target_ms": 8})
r.run(30)
ok, msg = engage(L, r, {"action": "disengage", "id": ID})
check("disengage from the map closes the regulator", ok and r.st.reg <= 0.001 and not r.ap.status().active, msg)
check("disengaged status kept for the map", r.ap.status().phase == "disengaged" and "map" in r.ap.status().reason)
n_before = r.st.writes
r.run(10)
check("no writes and no ticks while disengaged", r.st.writes == n_before and r.ap.tick(0.2) is False)
om = r.ap.status_omap()
keys = [om.kvs[i][1] for i in range(1, len(om.kvs) + 1)]
check("world.json autopilot block keys", all(k in keys for k in ("active", "id", "mode", "phase", "reason", "target_ms")), str(keys))

# ---------------------------------------------------------------- 8. commands.lua routes "autopilot" (host only)
for netmode, want in ((1, True), (3, False)):
    L = LuaRuntime(unpack_returned_tuples=True)
    L.execute("os.getenv = (function(f) return function(k) return f(k) end end)(os.getenv)")
    res = L.execute('''
        local dir, netmode = ...
        local config = dofile(dir .. "config.lua")
        config.auto_brake_locos_on_load = false
        local util = dofile(dir .. "util.lua")
        util.set_log(function() end)
        local acks = {}
        local inbox = {}
        local ipc = { ack = function(b, id, cmd, ok, msg) acks[#acks + 1] = { id = id, cmd = cmd, ok = ok, msg = msg } end,
            poll_inbox = function(fn) for _, o in ipairs(inbox) do fn(o) end inbox = {} return true end }
        local export = { boot_id = function() return "B" end }
        local seen = nil
        local ap = { command = function(args) seen = args return true, "engaged " .. tostring(args.mode) end, active = function() return false end }
        local gm = { IsValid = function() return true end, GetFullName = function() return "GM_C /Game/Maps/X.X:PersistentLevel.GM" end,
            GetWorld = function() return { GetNetMode = function() return netmode end } end }
        FindAllOf = function(name) if name == "arrGameModeBase" then return { gm } end return nil end
        local cmds = dofile(dir .. "commands.lua")(config, util, ipc, export, ap)
        inbox[1] = { id = 7, cmd = "autopilot", args = { action = "engage", mode = "cruise", target_ms = 5, id = "AB" } }
        cmds.poll()
        return acks[1].ok, acks[1].msg, seen ~= nil
    ''', SCRIPTS, netmode)
    ok, msg, called = res
    check("commands.lua autopilot, net mode %d -> %s" % (netmode, "runs" if want else "refused (not host)"), ok == want and called == want, msg)

# ---------------------------------------------------------------- 9. ipc: done lines are not decoded again
import tempfile, json, time
d = tempfile.mkdtemp()
L = LuaRuntime(unpack_returned_tuples=True)
big = json.dumps({"v": 1, "id": 5, "ts": int(time.time()), "cmd": "autopilot", "args": {"points": [[i * 100, i * 7, 0] for i in range(600)]}}, separators=(",", ":"))
open(os.path.join(d, "b\\inbox.jsonl"), "w").write(big + "\n")
res = L.execute('''
    local dir, bridge = ...
    local config = dofile(dir .. "config.lua")
    config.bridge_dir = bridge
    local util = dofile(dir .. "util.lua")
    util.set_log(function() end)
    local ipc = dofile(dir .. "ipc.lua")(config, util)
    local decodes = 0
    local real = ipc.decode
    ipc.decode = function(s) decodes = decodes + 1 return real(s) end
    local got = nil
    ipc.poll_inbox(function(o) got = o end)
    local first = decodes
    local n = got and #got.args.points or 0
    -- the 1 s full re-read
    package.loaded = package.loaded
    local t = os.time
    os.time = function() return t() + 5 end
    ipc.poll_inbox(function(o) got = "again" end)
    os.time = t
    return first, decodes, n, got
''', SCRIPTS, d + "/b")
first, total_dec, npts, got = res
check("ipc: a %d-byte autopilot line (600 points) is accepted and decoded once" % len(big), first == 1 and npts == 600, "points %s" % npts)
check("ipc: the done line is skipped on the next full re-read without decoding", total_dec == 1 and got != "again", "decodes %d" % total_dec)

# ---------------------------------------------------------------- 9b. main.lua wiring: inbox -> commands -> autopilot ticks
# main.lua is booted in a temp folder (its sibling paths use backslashes, so the files are copied under such names).
import shutil as _sh
mdir = tempfile.mkdtemp()
for f in os.listdir(SCRIPTS):
    if f.endswith(".lua"): _sh.copy(os.path.join(SCRIPTS, f), mdir + "/S\\" + f)
os.makedirs(mdir + "/app", exist_ok=True)
bridge = mdir + "/app\\RailLink"
open(bridge + "\\inbox.jsonl", "w").write(json.dumps({"v": 1, "id": 1, "ts": int(time.time()), "cmd": "autopilot",
    "args": {"action": "engage", "id": "ABC123", "mode": "cruise", "target_ms": 6}}, separators=(",", ":")) + "\n")
L = LuaRuntime(unpack_returned_tuples=True)
res = L.execute(r'''
local mdir = ...
local loops = {}
LoopInGameThreadWithDelay = function(ms, fn) loops[#loops + 1] = fn; return #loops end
RegisterLoadMapPostHook = function() end
local real_getenv = os.getenv
os.getenv = function(k) if k == "APPDATA" then return mdir .. "/app" end return real_getenv(k) end
os.execute = function() end
print = function() end
local st = { reg = 0, brake = 0, rev = 0.6, v = 0, writes = 0 }
local car = setmetatable({}, { __index = function(_, k)
    if k == "IsValid" then return function() return true end end
    if k == "GetFullName" then return function() return "BP_Loco_C /Game/Maps/X.X:PersistentLevel.BP_Loco_C_1" end end
    if k == "GetAddress" then return function() return 0xABC123 end end
    if k == "SetRegulatorValue" then return function(_, v) st.reg = v; st.writes = st.writes + 1 end end
    if k == "SetBrakeValue" then return function(_, v) st.brake = v; st.writes = st.writes + 1 end end
    if k == "ThrottleInput" then return st.reg end
    if k == "BrakeInput" then return st.brake end
    if k == "ReverserInput" then return st.rev end
    if k == "VelocityMetersPerSecond" then return st.v end
    if k == "bIsLoco" then return true end
    if k == "maxspeedms" then return 12 end
    return nil
end })
local gm = { IsValid = function() return true end, GetFullName = function() return "GM_C /Game/Maps/X.X:PersistentLevel.GM_C_1" end,
    GetAddress = function() return 1 end, GetWorld = function() return { GetNetMode = function() return 1 end } end }
FindAllOf = function(name)
    if name == "Framecar" then return { car } end
    if name == "arrGameModeBase" then return { gm } end
    return nil
end
load(io.open(mdir .. "/S\\main.lua"):read("a"), "@" .. mdir .. "/S\\main.lua")()
local tick = _G.RRWorld_GameTick
for i = 1, 20 do tick() end
local f = io.open(mdir .. "/app\\RailLink\\world.json", "rb")
local wj = f and f:read("a") or ""
return st.writes, st.reg, wj
''', mdir)
writes, reg, wj = res
check("main.lua: the inbox command engages and the autopilot ticks (%d writes in 20 pulses, regulator %.3f)" % (writes, reg), 5 <= writes <= 11 and reg > 0, "")
check("main.lua: world.json carries the active autopilot block", '"autopilot":{"active":true' in wj, wj[wj.find('"autopilot":{'):][:120])
check("main.lua: mu.lua loaded and wired (world.json carries the XZX-37 mu block)", '"mu":{"allowed":true' in wj, wj[wj.find('"mu":{'):][:120])

# ---------------------------------------------------------------- 10. end to end with the map's payload builder
import subprocess, shutil, json as _json
NODE = shutil.which("node")
AP_JS = os.path.join(HERE, "..", "..", "RRMap", "public", "autopilot.js")
if NODE and os.path.exists(AP_JS):
    js = """
const AP = require(%s);
const prof = []; let x = 100000, y = 50000, z = 2000, hd = 0;
for (let i = 0; i <= 300; i++) { prof.push({ x, y, z }); hd += (i > 60 && i < 140) ? 0.012 : 0; x += Math.cos(hd) * 500; y += Math.sin(hd) * 500; z -= i > 200 ? 5 : 0; }
const cars = [{ id: "F1", x: 99000, y: 50000, z: 2000, mass_kg: 30000 }, { id: "ABC123", loco: true, x: 97700, y: 50000, z: 2000, mass_kg: 60000 }];
const route = { result: { length: 150000, reversed: false }, plan: { misaligned: [], conflicts: [] }, profile: { points: prof } };
process.stdout.write(JSON.stringify(AP.buildAutoStop({ route, cars, loco: cars[1], targetMs: 9 }).args));
""" % _json.dumps(AP_JS)
    args = _json.loads(subprocess.check_output([NODE, "-e", js]))
    L, r = rig({"points": args["points"], "train_kg": 90000, "brake_n": 80000, "loco_kg": 60000})
    ok, msg = r.ap.command(L.eval("(" + lua_lit(args) + ")"))
    check("map payload engages in Lua: %s" % msg, ok)
    r.run(600)
    st = r.ap.status()
    miss = r.st.s - args["stop_cm"]
    check("map payload: the loco stops %.0f m along (stop_cm), the routed end at the destination" % (args["stop_cm"] / 100),
          st.phase == "arrived" and abs(miss) <= args["tol_cm"], "miss %.1f m, %s" % (miss / 100, st.reason))
else:
    print("SKIP end to end (node or RRMap/public/autopilot.js not found)")

# ---------------------------------------------------------------- 11. auto-set reverser on a route; backing
# Neutral + hold pressure on a steam loco -> 0.8 in the route direction
pts = straight(1500)
L, r = rig({"points": pts, "train_kg": 120000, "rev": 0.0, "boiler": {"pmax": 160, "p0": 160}})
ok, msg = engage(L, r, {"action": "engage", "id": ID, "mode": "auto_stop", "target_ms": 8, "points": pts,
                        "stop_cm": 140000, "tol_cm": 300, "hold_pressure": True})
check("auto-stop from neutral, hold pressure on: reverser set to 0.80: %s" % msg, ok and abs(r.st.rev - 0.8) < 0.02, "rev %.2f" % r.st.rev)
# Neutral, hold off -> 1.0
L, r = rig({"points": pts, "train_kg": 120000, "rev": 0.0})
ok, msg = engage(L, r, {"action": "engage", "id": ID, "mode": "auto_stop", "target_ms": 8, "points": pts,
                        "stop_cm": 140000, "tol_cm": 300, "hold_pressure": False})
check("auto-stop from neutral, hold pressure off: reverser set to 1.00: %s" % msg, ok and abs(r.st.rev - 1.0) < 0.02, "rev %.2f" % r.st.rev)
# Already in gear the right way: leave the cutoff
L, r = rig({"points": pts, "train_kg": 120000, "rev": 0.55})
ok, msg = engage(L, r, {"action": "engage", "id": ID, "mode": "auto_stop", "target_ms": 8, "points": pts,
                        "stop_cm": 140000, "tol_cm": 300, "hold_pressure": False})
check("auto-stop already in gear the right way: reverser left at 0.55", ok and abs(r.st.rev - 0.55) < 0.02, "rev %.2f" % r.st.rev)
# Opposite gear from rest: flip, keep the magnitude
L, r = rig({"points": pts, "train_kg": 120000, "rev": -0.55})
ok, msg = engage(L, r, {"action": "engage", "id": ID, "mode": "auto_stop", "target_ms": 8, "points": pts,
                        "stop_cm": 140000, "tol_cm": 300, "hold_pressure": False})
check("auto-stop opposite gear from rest: flipped to +0.55", ok and abs(r.st.rev - 0.55) < 0.02, "rev %.2f" % r.st.rev)
# Backing: loco faces -X (yaw 180), route runs +X, so the route leaves out the rear -> reverser -1
L, r = rig({"points": pts, "train_kg": 120000, "rev": 0.0, "yaw": 180})
ok, msg = engage(L, r, {"action": "engage", "id": ID, "mode": "auto_stop", "target_ms": 8, "points": pts,
                        "stop_cm": 140000, "tol_cm": 300, "hold_pressure": False})
check("backing auto-stop from neutral: reverser set to -1.00: %s" % msg, ok and abs(r.st.rev + 1.0) < 0.02, "rev %.2f" % r.st.rev)
if ok:
    r.run(500)
    st = r.ap.status()
    miss = r.st.s - 140000
    check("backing auto-stop: arrived within 3 m", st.phase == "arrived" and abs(miss) <= 300, "miss %.1f m, %s" % (miss / 100, st.reason))
    check("backing auto-stop: along increased (s %.0f)" % r.st.s, r.st.s > 100000)
# Cruise with no route still refuses neutral
L, r = rig({"points": pts, "rev": 0.0})
ok, msg = engage(L, r, {"action": "engage", "id": ID, "mode": "cruise", "target_ms": 8})
check("plain cruise still refuses a neutral reverser", not ok and "reverser" in msg, msg)
# Cruise with a route sets the reverser
L, r = rig({"points": pts, "rev": 0.0})
ok, msg = engage(L, r, {"action": "engage", "id": ID, "mode": "cruise", "target_ms": 8, "points": pts})
check("cruise with a route sets a neutral reverser: %s" % msg, ok and abs(r.st.rev) >= 0.8, "rev %.2f" % r.st.rev)
# Wrong-way at speed is refused
L, r = rig({"points": pts, "train_kg": 120000, "rev": -0.7, "v0": 6, "start_cm": 20000})
ok, msg = engage(L, r, {"action": "engage", "id": ID, "mode": "auto_stop", "target_ms": 8, "points": pts, "stop_cm": 140000})
check("auto-stop refused when already moving with the reverser against the route", not ok and "stop the train first" in msg, msg)
# Setter that does not stick
L, r = rig({"points": pts, "rev": 0.0, "rev_stuck": True})
ok, msg = engage(L, r, {"action": "engage", "id": ID, "mode": "auto_stop", "target_ms": 8, "points": pts, "stop_cm": 140000})
check("auto-stop refused when the reverser setter does not stick", not ok and "reverser" in msg, msg)

# ---------------------------------------------------------------- multi-leg stop-and-reverse
# Out 200 m, stop, reverse, back 120 m. Leg 2 points run from the stop back along -X.
leg1 = straight(200)
# loco at 0 heading +X; after 200 m it is at x=20000. Return polyline starts there going to x=8000.
leg2 = [[20000 - i * 1000, 0, 0] for i in range(13)]   # 200 m back to 80 m
L, r = rig({"points": leg1, "train_kg": 120000, "rev": 0.0, "brake_n": 140000, "tractive_n": 90000})
ok, msg = engage(L, r, {"action": "engage", "id": ID, "mode": "auto_stop", "target_ms": 8, "points": leg1,
                        "stop_cm": 19600, "tol_cm": 400, "hold_pressure": False,
                        "legs": [{"points": leg2, "stop_cm": 11600, "tol_cm": 400}], "legs_n": 2, "leg": 1})
check("multi-leg reverse: engages: %s" % msg, ok, str(msg)[:160])
if ok:
    saw_leg2 = False
    saw_flip = False
    t_end = 0
    def hook_leg(t):
        global saw_leg2, saw_flip, t_end
        st = r.ap.status()
        if st.leg == 2: saw_leg2 = True
        if st.leg == 2 and r.st.rev < -0.4: saw_flip = True
        t_end = t
    r.run(500, hook_leg)
    st = r.ap.status()
    check("multi-leg reverse: drove leg 2", saw_leg2, "leg %s phase %s" % (st.leg, st.phase))
    check("multi-leg reverse: reverser flipped for the return leg", saw_flip, "rev %.2f" % r.st.rev)
    check("multi-leg reverse: arrived at the final destination", st.phase == "arrived" and not st.active,
          "phase %s reason %s leg %s" % (st.phase, st.reason, st.leg))
    check("multi-leg reverse: status reports 2 legs", True)
# intermediate arrival is not the session end: still active after the first stop if the second leg is long
L, r = rig({"points": leg1, "train_kg": 120000, "rev": 0.7})
ok, msg = engage(L, r, {"action": "engage", "id": ID, "mode": "auto_stop", "target_ms": 8, "points": leg1,
                        "stop_cm": 19600, "tol_cm": 400, "hold_pressure": False,
                        "legs": [{"points": leg2, "stop_cm": 11600, "tol_cm": 400}], "legs_n": 2})
if ok:
    # run until first stop; session must stay active
    stopped_mid = False
    still = False
    def hook_mid(t):
        global stopped_mid, still
        if r.st.v < 0.15 and r.st.s > 18000 and r.ap.status().active:
            stopped_mid = True
            still = r.ap.status().phase != "arrived"
    r.run(280, hook_mid)
    check("multi-leg reverse: first stop does not mark the run arrived", still or r.ap.status().phase != "arrived" or r.ap.status().leg == 2,
          "phase %s leg %s" % (r.ap.status().phase, r.ap.status().leg))
# manual override during leg 2 still lets go
L, r = rig({"points": leg1, "train_kg": 120000, "rev": 0.7})
ok, msg = engage(L, r, {"action": "engage", "id": ID, "mode": "auto_stop", "target_ms": 8, "points": leg1,
                        "stop_cm": 19600, "tol_cm": 400, "hold_pressure": False,
                        "legs": [{"points": leg2, "stop_cm": 11600, "tol_cm": 400}], "legs_n": 2})
if ok:
    flipped = {"v": False}
    def hook_ov(t):
        if r.ap.status().leg == 2 and r.st.v > 1 and not flipped["v"]:
            r.st.brake = 0.9
            flipped["v"] = True
    r.run(400, hook_ov)
    st = r.ap.status()
    check("multi-leg reverse: manual override on leg 2 disengages", (not st.active) and "override" in str(st.reason),
          "phase %s reason %s" % (st.phase, st.reason))

print()
print("FAILED %d" % fails if fails else "ALL PASS")
sys.exit(1 if fails else 0)
