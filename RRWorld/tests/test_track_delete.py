"""XZX-65 track-deletion crash (needs lupa): the chunked track pass keeps its FindAllOf list of SplineTrack
actors across exports (track_chunk per export). A track the player deletes between two chunks of that pass is
still in the list; export_track then called K2_GetActorLocation on the destroyed actor, a native UE4SS
ProcessEvent crash that pcall cannot catch. The mock records any UFunction call on a destroyed object.
Usage: python3 RRWorld/tests/test_track_delete.py [scripts_dir]   (default ../Scripts)"""
import sys, os, re, json
from lupa import LuaRuntime
HERE = os.path.dirname(os.path.abspath(__file__))
SCRIPTS = os.path.abspath(sys.argv[1] if len(sys.argv) > 1 else os.path.join(HERE, "..", "Scripts")) + "/"
fails = 0
def check(name, ok, extra=""):
    global fails
    print(("PASS " if ok else "FAIL ") + name + (" " + extra if extra else ""))
    if not ok: fails += 1

def world(sc):
    L = LuaRuntime(unpack_returned_tuples=True)
    mk = L.eval('dofile("%s/mock_world.lua")' % HERE)
    lit = "{" + ",".join("%s=%s" % (k, json.dumps(v) if not isinstance(v, dict) else "{" + ",".join("%s=%s" % kv for kv in v.items()) + "}") for k, v in sc.items()) + "}"
    return L, mk(SCRIPTS, L.eval(lit))

def ids(s):
    return [x.upper() for x in re.findall(r'"id":\s*"?([0-9A-Fa-f]+)"?', s or "")]
def stale(r):
    return [str(x) for x in r.mock.stale_calls.values()]
def tracks_written(r):
    w = r.mock.wrote["world_tracks.json"]
    return w[len(w)] if w else ""
def n_tracks_written(r):
    w = r.mock.wrote["world_tracks.json"]
    return len(w) if w else 0
def addr(o):
    return "%X" % o.__addr

# 900 tracks, 300 per chunk: the pass after the first one takes 3 exports.
SC = {"tracks": 900, "config": {"track_interval_seconds": 2}}

# 1. plain track deleted between chunk 1 and chunk 2 of a pass
L, r = world(SC)
r.run(1, 2)
base_writes = n_tracks_written(r)
r.run(3, 3)                      # chunk 1 of the next pass (tracks 1..300)
check("pass in progress after chunk 1 (no new world_tracks yet)", n_tracks_written(r) == base_writes, str(n_tracks_written(r)))
victim = r.mock.tracks[450]      # in chunk 2 (tracks 301..600)
vid = addr(victim)
r.mock.delete_track(450)
r.run(4, 4)                      # chunk 2 walks over the deleted track
check("plain track deleted mid-pass: no UFunction call on the destroyed track", len(stale(r)) == 0, "; ".join(stale(r)[:3]))
r.run(5, 5)                      # chunk 3 finishes the pass
tw = tracks_written(r)
check("pass finished and wrote world_tracks", n_tracks_written(r) == base_writes + 1, str(n_tracks_written(r)))
check("deleted track left out of world_tracks", vid not in ids(tw))
check("other tracks still exported", len(ids(tw)) >= 899, str(len(ids(tw))))
check("later exports still no stale call", (r.run(6, 12) or True) and len(stale(r)) == 0, "; ".join(stale(r)[:3]))

# 2. switch deleted between chunks: not exported as a switch, not kept for dispatch
L, r = world(SC)
r.run(1, 2)
r.run(3, 3)
# find a switch in chunk 3 (tracks 601..900): every 14th track is a switch
swi = next(i for i in range(602, 900) if i % 14 == 0)
sw = r.mock.tracks[swi]
swid = addr(sw)
before = r.frames[3]
check("switch present before deletion", swid in before)
r.mock.delete_track(swi)
r.run(4, 6)
check("switch deleted mid-pass: no UFunction call on the destroyed switch", len(stale(r)) == 0, "; ".join(stale(r)[:3]))
check("deleted switch left out of world.json switches", swid not in r.frames[6])
check("deleted switch left out of world_tracks", swid not in ids(tracks_written(r)))
ok = r.mock.export.switch_state(swid)
check("dispatch switch_state of the deleted switch is nil", ok is None, str(ok))
check("dispatch switch_obj of the deleted switch is nil", r.mock.export.switch_obj(swid) is None)

# 3. switch deleted while it sits in the cached switch list (between passes)
L, r = world(SC)
r.run(1, 2)
swi = 28
sw = r.mock.tracks[swi]
swid = addr(sw)
check("cached switch present", swid in r.frames[2])
r.mock.delete_track(swi)
r.run(3, 3)
check("switch deleted between passes: no stale call", len(stale(r)) == 0, "; ".join(stale(r)[:3]))
check("switch deleted between passes: dropped from world.json", swid not in r.frames[3])

# 4. several tracks deleted at once (a whole stretch) across a chunk boundary
L, r = world(SC)
r.run(1, 2)
r.run(3, 3)
gone = []
for k in range(10):
    o = r.mock.tracks[301]
    gone.append(addr(o))
    r.mock.delete_track(301)
r.run(4, 5)
check("10 tracks deleted mid-pass: no stale call", len(stale(r)) == 0, "; ".join(stale(r)[:3]))
tw = ids(tracks_written(r))
check("10 deleted tracks left out of world_tracks", all(g not in tw for g in gone))

# 5. util helpers never call a UFunction on a destroyed actor
L, r = world(SC)
r.run(1, 2)
o = r.mock.delete_track(5)
u = r.mock.util
check("util.actor_pos on destroyed actor -> nil", u.actor_pos(o) is None)
check("util.actor_yaw on destroyed actor -> nil", u.actor_yaw(o) is None)
a, b = u.actor_yaw_pitch(o)
check("util.actor_yaw_pitch on destroyed actor -> nil, nil", a is None and b is None)
check("util.actor_pitch on destroyed actor -> nil", u.actor_pitch(o) is None)
check("util helpers: no stale call", len(stale(r)) == 0, "; ".join(stale(r)[:3]))
live = r.mock.tracks[6]
x, y, z = u.actor_pos(live)
check("util.actor_pos on a live actor unchanged", x is not None and abs(x - live.X) < 0.01, str(x))

print("checks done, fails =", fails)
sys.exit(1 if fails else 0)
