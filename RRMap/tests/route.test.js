// XZX-35 route finder tests: node --test RRMap/tests/route.test.js
// Synthetic layouts cover the rules; the last block runs against the live world_tracks.json snapshot (read-only)
// when it exists (%APPDATA%\RailLink\world_tracks.json, or RAILLINK_WORLD_TRACKS=path).
"use strict";
const test = require("node:test");
const assert = require("node:assert");
const fs = require("fs");
const path = require("path");
const R = require("../public/route.js");

// Straight piece helper: tangents = chord, so t is linear along the piece.
function piece(id, type, a, b, conn, extra) {
    const tan = { x: b.x - a.x, y: b.y - a.y, z: (b.z || 0) - (a.z || 0) };
    return Object.assign({ id: id, type: type, "class": "BP_SplineTrack_914_" + type, switch: false,
        start: { x: a.x, y: a.y, z: a.z || 0 }, end: { x: b.x, y: b.y, z: b.z || 0 },
        start_tangent: tan, end_tangent: tan,
        connections: Object.assign({ start1: null, end1: null, end2: null, end3: null }, conn) }, extra || {});
}
function rightSwitch(id, toe, dir, conn, state) {
    // through leg 1879 cm along dir; end2 (diverging right) sits 1863 along, 185 to the +90 degree side
    const end = { x: toe.x + dir.x * 1879, y: toe.y + dir.y * 1879, z: toe.z || 0 };
    return piece(id, "Switch", toe, end, conn, { "class": "BP_SplineTrack_914_switch_right_C", switch: true, state: state || 0, max_state: 1 });
}
function branchPoint(toe, dir) { return { x: toe.x + dir.x * 1863 - dir.y * 185, y: toe.y + dir.y * 1863 + dir.x * 185, z: toe.z || 0 }; }

// Yard: A ->(toe) S -> end1 B (through) / end2 C (diverging right).
function yard() {
    const toe = { x: 10000, y: 0 }, dir = { x: 1, y: 0 };
    const br = branchPoint(toe, dir);
    return [
        piece("A", "Track", { x: 0, y: 0 }, toe, { end1: "S" }),
        rightSwitch("S", toe, dir, { start1: "A", end1: "B", end2: "C" }, 0),
        piece("B", "Track", { x: 11879, y: 0 }, { x: 30000, y: 0 }, { start1: "S" }),
        piece("C", "Track", br, { x: 30000, y: 3000 }, { start1: "S" }),
        // cosmetic ballast copy of A must be ignored
        piece("A_ballast", "Ballast", { x: 0, y: 0 }, toe, {})
    ];
}
function spotOn(g, id, t) {
    const s = g.splines[g.byId[id]];
    return { spline: s.index, geom: s.geoms[0], key: g.geoms[s.geoms[0]].key, t: t };
}

test("graph: ballast skipped, ports linked both ways, switch legs and traversal rules", () => {
    const g = R.buildGraph({ tracks: yard() });
    assert.strictEqual(g.splines.length, 4);
    const S = g.splines[g.byId.S];
    assert.deepStrictEqual(Object.keys(S.ports).sort(), ["end1", "end2", "start1"]);
    assert.deepStrictEqual(S.ports.end2.link, { spline: g.byId.C, key: "start1" });
    // the end2 port is where C starts (the joint), not the spline end
    assert.ok(Math.hypot(S.ports.end2.pos.x - 11863, S.ports.end2.pos.y - 185) < 1);
    const rules = S.trav.map((t) => t.from + ">" + t.to + ":" + t.req).sort();
    assert.deepStrictEqual(rules, ["end1>start1:0", "end2>start1:1", "start1>end1:0", "start1>end2:1"]);
    // no leg-to-leg traversal through the frog
    assert.ok(!S.trav.some((t) => t.from !== "start1" && t.to !== "start1"));
});

test("pathfinding: facing move through the toe picks the diverging leg and needs state 1", () => {
    const g = R.buildGraph(yard());
    const start = Object.assign(spotOn(g, "A", 0.5), { dir: 1 });
    const p = R.findPath(g, start, spotOn(g, "C", 0.5));
    assert.ok(p, "route found");
    assert.deepStrictEqual(p.segments.map((s) => s.id), ["A", "S", "C"]);
    assert.strictEqual(p.switches.length, 1);
    assert.strictEqual(p.switches[0].required, 1);
    assert.strictEqual(p.switches[0].facing, true);
    assert.ok(Math.abs(p.length - (5000 + g.geoms[g.splines[g.byId.S].legs.end2].len + g.geoms[g.splines[g.byId.C].geoms[0]].len / 2)) < 5);
});

test("pathfinding: no U-turn through a frog (B heading back cannot reach C)", () => {
    const g = R.buildGraph(yard());
    const start = Object.assign(spotOn(g, "B", 0.5), { dir: -1 });
    assert.strictEqual(R.findPath(g, start, spotOn(g, "C", 0.5)), null);
    // but heading back from B reaches A through the toe, trailing the switch set to through (state 0)
    const p = R.findPath(g, start, spotOn(g, "A", 0.5));
    assert.deepStrictEqual(p.segments.map((s) => s.id), ["B", "S", "A"]);
    assert.strictEqual(p.switches[0].required, 0);
    assert.strictEqual(p.switches[0].facing, false);
});

test("pathfinding: trailing move from the branch needs the switch on the branch", () => {
    const g = R.buildGraph(yard());
    const p = R.findPath(g, Object.assign(spotOn(g, "C", 0.5), { dir: -1 }), spotOn(g, "A", 0.2));
    assert.deepStrictEqual(p.switches.map((s) => [s.id, s.required, s.facing]), [["S", 1, false]]);
});

test("pathfinding: destination behind the train only with allowReverse, flagged reversed", () => {
    const g = R.buildGraph(yard());
    const from = { x: 20000, y: 0, hx: 1, hy: 0 };           // on B heading east
    const none = R.routeFrom(g, from, { x: 5000, y: 0 }, {});
    assert.ok(none.error);
    const back = R.routeFrom(g, from, { x: 5000, y: 0 }, { allowReverse: true });
    assert.ok(!back.error);
    assert.strictEqual(back.reversed, true);
    assert.deepStrictEqual(back.segments.map((s) => s.id), ["B", "S", "A"]);
    // same piece, ahead: a direct single segment
    const ahead = R.routeFrom(g, from, { x: 25000, y: 0 }, {});
    assert.strictEqual(ahead.segments.length, 1);
    assert.ok(Math.abs(ahead.length - 5000) < 2);
});

function loopTracks() {
    // Line W-M-E plus a long loop E -> north -> west -> south back to W.
    return [
        piece("W", "Track", { x: 0, y: 0 }, { x: 10000, y: 0 }, { end1: "M", start1: "L3" }),
        piece("M", "Track", { x: 10000, y: 0 }, { x: 30000, y: 0 }, { start1: "W", end1: "E" }),
        piece("E", "Track", { x: 30000, y: 0 }, { x: 40000, y: 0 }, { start1: "M", end1: "L1" }),
        piece("L1", "Track", { x: 40000, y: 0 }, { x: 40000, y: 20000 }, { start1: "E", end1: "L2" }),
        piece("L2", "Track", { x: 40000, y: 20000 }, { x: 0, y: 20000 }, { start1: "L1", end1: "L3" }),
        piece("L3", "Track", { x: 0, y: 20000 }, { x: 0, y: 0 }, { start1: "L2", end1: "W" }),
    ];
}
function assertLegDrivable(g, path, label) {
    assert.ok(path && !path.error, (path && path.error) || label);
    const legs = path.legs && path.legs.length ? path.legs : [path];
    legs.forEach((leg, i) => {
        assert.ok(R.pathContinuous(g, leg), label + " leg " + (i + 1) + " is continuous and one-way");
        const segs = leg.segments || [];
        for (let k = 1; k < segs.length; k++) {
            const a = segs[k - 1], b = segs[k];
            const geoA = g.geoms[a.geom], geoB = g.geoms[b.geom];
            const pa = R.curveAt(geoA.g, a.tb), pb = R.curveAt(geoB.g, b.ta);
            assert.ok(Math.hypot(pa.x - pb.x, pa.y - pb.y) < 80, label + " gap at joint " + k);
        }
    });
}

test("pathfinding: destination behind takes a forward loop so the engine stays in front; Flip still routes from the other end", () => {
    const g = R.buildGraph(loopTracks());
    const from = { x: 20000, y: 0, hx: 1, hy: 0 };   // on M heading east
    const around = R.routeFrom(g, from, { x: 2000, y: 0 }, { allowReverse: true, trainCm: 2000 });
    assert.ok(!around.error, around.error);
    assert.strictEqual(around.reversed, false, "heads out around the loop rather than backing up");
    assert.ok(around.segments.some((s) => s.id === "L1" || s.id === "L2" || s.id === "L3"),
        "forward path uses the loop: " + around.segments.map((s) => s.id).join(","));
    assert.ok(around.length > 50000, "loop is the long way round: " + around.length);
    assertLegDrivable(g, around, "loop dest behind");
    const ahead = R.routeFrom(g, from, { x: 35000, y: 0 }, { allowReverse: true, trainCm: 2000 });
    assert.strictEqual(ahead.reversed, false);
    // Flip: heading west from the other end, dest 2000 is ahead
    const flipped = R.routeFrom(g, { x: 18000, y: 0, hx: -1, hy: 0 }, { x: 2000, y: 0 }, { allowReverse: true, trainCm: 2000 });
    assert.ok(!flipped.error, flipped.error);
    assert.strictEqual(flipped.reversed, false, "after Flip the other end heads out");
    assert.ok(flipped.length < 25000, "flipped heading reaches dest without the loop: " + flipped.length);
});

test("pathfinding: backing up only when no forward route exists", () => {
    const g = R.buildGraph(yard());
    const from = { x: 20000, y: 0, hx: 1, hy: 0 };
    const back = R.routeFrom(g, from, { x: 5000, y: 0 }, { allowReverse: true, trainCm: 2000 });
    assert.ok(!back.error, back.error);
    assert.strictEqual(back.reversed, true, "stub yard has no forward route behind");
    assertLegDrivable(g, back, "yard backing");
});

test("toe-to-toe switches and a crossover (leg joined to leg) route without gaps", () => {
    // S1 faces east at x=0, S2 faces west at the same toe (like the real Lake Valley pairs).
    const o = { x: 0, y: 0 };
    const S1 = rightSwitch("S1", o, { x: 1, y: 0 }, { start1: "S2", end1: "E1", end2: "X1" }, 0);
    const S2 = rightSwitch("S2", o, { x: -1, y: 0 }, { start1: "S1", end1: "W1", end2: "W2" }, 0);
    const tracks = [S1, S2,
        piece("E1", "Track", { x: 1879, y: 0 }, { x: 9000, y: 0 }, { start1: "S1" }),
        piece("X1", "Track", branchPoint(o, { x: 1, y: 0 }), { x: 9000, y: 900 }, { start1: "S1" }),
        piece("W1", "Track", { x: -1879, y: 0 }, { x: -9000, y: 0 }, { start1: "S2" }),
        piece("W2", "Track", branchPoint(o, { x: -1, y: 0 }), { x: -9000, y: -900 }, { start1: "S2" })];
    const g = R.buildGraph(tracks);
    const p = R.findPath(g, Object.assign(spotOn(g, "W2", 0.5), { dir: -1 }), spotOn(g, "X1", 0.5));
    assert.deepStrictEqual(p.segments.map((s) => s.id), ["W2", "S2", "S1", "X1"]);
    assert.deepStrictEqual(p.switches.map((s) => [s.id, s.required]), [["S2", 1], ["S1", 1]]);

    // Crossover: two right switches facing each other on parallel tracks, end2 joined to end2.
    const a = { x: 0, y: 0 }, b = { x: 3726, y: 370 };
    const XA = rightSwitch("XA", a, { x: 1, y: 0 }, { start1: "PA", end1: "QA", end2: "XB" }, 1);
    const XB = rightSwitch("XB", b, { x: -1, y: 0 }, { start1: "PB", end1: "QB", end2: "XA" }, 1);
    const g2 = R.buildGraph([XA, XB,
        piece("PA", "Track", { x: -5000, y: 0 }, a, { end1: "XA" }),
        piece("QA", "Track", { x: 1879, y: 0 }, { x: 9000, y: 0 }, { start1: "XA" }),
        piece("PB", "Track", { x: 9000, y: 370 }, b, { end1: "XB" }),
        piece("QB", "Track", { x: 3726 - 1879, y: 370 }, { x: -5000, y: 370 }, { start1: "XB" })]);
    const pa = g2.splines[g2.byId.XA].ports.end2.pos, pb = g2.splines[g2.byId.XB].ports.end2.pos;
    assert.ok(Math.hypot(pa.x - pb.x, pa.y - pb.y) < 5, "crossover legs meet (blueprint offset)");
    // Eastbound on A, the crossover lands on B still eastbound: out through XB's toe to PB.
    const p2 = R.findPath(g2, Object.assign(spotOn(g2, "PA", 0.5), { dir: 1 }), spotOn(g2, "PB", 0.5));
    assert.deepStrictEqual(p2.segments.map((s) => s.id), ["PA", "XA", "XB", "PB"]);
    assert.deepStrictEqual(p2.switches.map((s) => [s.id, s.required, s.facing]), [["XA", 1, true], ["XB", 1, false]]);
    // QB (behind XB's frog on B) would need a reversal: not reachable heading east.
    assert.strictEqual(R.findPath(g2, Object.assign(spotOn(g2, "PA", 0.5), { dir: 1 }), spotOn(g2, "QB", 0.5)), null);
});

test("diamond crossing: straight over only, never turning onto the crossing route", () => {
    const X = piece("X", "Crossing", { x: -200, y: 0 }, { x: 200, y: 0 }, { start1: "W", end1: "E", end2: "S", end3: "N" },
        { "class": "BP_SplineTrack_914_switch_cross90_C", switch: true });
    const g = R.buildGraph([X,
        piece("W", "Track", { x: -5000, y: 0 }, { x: -200, y: 0 }, { end1: "X" }),
        piece("E", "Track", { x: 200, y: 0 }, { x: 5000, y: 0 }, { start1: "X" }),
        piece("S", "Track", { x: 0, y: -5000 }, { x: 0, y: -200 }, { end1: "X" }),
        piece("N", "Track", { x: 0, y: 200 }, { x: 0, y: 5000 }, { start1: "X" })]);
    const fromW = Object.assign(spotOn(g, "W", 0.5), { dir: 1 });
    assert.deepStrictEqual(R.findPath(g, fromW, spotOn(g, "E", 0.5)).segments.map((s) => s.id), ["W", "X", "E"]);
    assert.strictEqual(R.findPath(g, fromW, spotOn(g, "N", 0.5)), null);
    const fromS = Object.assign(spotOn(g, "S", 0.5), { dir: 1 });
    const p = R.findPath(g, fromS, spotOn(g, "N", 0.5));
    assert.deepStrictEqual(p.segments.map((s) => s.id), ["S", "X", "N"]);
    assert.strictEqual(p.switches.length, 0, "crossings are never lined");
});

test("switch plan: only misaligned switches, exact commands, world ids, unknowns and conflicts", () => {
    const path = { switches: [
        { id: "S1", required: 1, facing: true, x: 0, y: 0 },
        { id: "S2", required: 0, facing: false, x: 1, y: 1 },
        { id: "S3", required: 1, facing: true, x: 2, y: 2 },
        { id: "S1", required: 0, facing: false, x: 0, y: 0 }
    ] };
    const states = { S1: 0, S2: 0, S3: null };
    const plan = R.switchPlan(path, (id) => states[id], (id) => "w-" + id);
    assert.strictEqual(plan.switches.length, 3);
    assert.strictEqual(plan.aligned, 1);
    assert.deepStrictEqual(plan.misaligned.map((s) => s.id), ["S1", "S3"]);
    assert.strictEqual(plan.switches[2].unknown, true);
    assert.deepStrictEqual(plan.commands, [
        { cmd: "switch", args: { id: "w-S1", state: 1 } },
        { cmd: "switch", args: { id: "w-S3", state: 1 } }
    ]);
    assert.deepStrictEqual(plan.conflicts, [{ id: "S1", states: [1, 0] }]);
    // everything lined -> no commands
    const done = R.switchPlan({ switches: [{ id: "S2", required: 0 }] }, () => 0);
    assert.deepStrictEqual(done.commands, []);
});

test("switch plan from a real path matches the format map.js sends (cmd switch, args id + state)", () => {
    const g = R.buildGraph(yard());
    const p = R.findPath(g, Object.assign(spotOn(g, "A", 0.5), { dir: 1 }), spotOn(g, "C", 0.5));
    const plan = R.switchPlan(p, () => 0);
    assert.deepStrictEqual(plan.commands, [{ cmd: "switch", args: { id: "S", state: 1 } }]);
    assert.deepStrictEqual(R.switchPlan(p, () => 1).commands, []);
});

test("grade profile: elevation, max up/down in the direction of travel, and train max comparison", () => {
    // flat 100 m, 2% up for 200 m, 4% up for 50 m, then 3% down for 100 m
    const pts = [{ x: 0, z: 0 }, { x: 10000, z: 0 }, { x: 30000, z: 400 }, { x: 35000, z: 600 }, { x: 45000, z: 300 }];
    const tr = [];
    for (let i = 0; i < pts.length - 1; i++) {
        tr.push(piece("P" + i, "Track", { x: pts[i].x, y: 0, z: pts[i].z }, { x: pts[i + 1].x, y: 0, z: pts[i + 1].z },
            { start1: i ? "P" + (i - 1) : null, end1: i < pts.length - 2 ? "P" + (i + 1) : null }));
    }
    const g = R.buildGraph(tr);
    const p = R.findPath(g, Object.assign(spotOn(g, "P0", 0), { dir: 1 }), spotOn(g, "P3", 1));
    assert.deepStrictEqual(p.segments.map((s) => s.id), ["P0", "P1", "P2", "P3"]);
    const prof = R.gradeProfile(g, p, { trainMax: 3 });
    assert.ok(Math.abs(prof.length - 45000) < 50, "horizontal length " + prof.length);
    assert.ok(Math.abs(prof.rise - 600) < 1);
    assert.ok(Math.abs(prof.fall - 300) < 1);
    assert.ok(Math.abs(prof.net - 300) < 1);
    assert.ok(Math.abs(prof.maxUp - 4) < 0.05, "max up " + prof.maxUp);
    assert.ok(Math.abs(prof.maxDown + 3) < 0.05, "max down " + prof.maxDown);
    assert.ok(prof.maxUpAt > 30000 && prof.maxUpAt < 35000);
    // only the 4% stretch exceeds a 3% train
    assert.strictEqual(prof.exceed.length, 1);
    assert.ok(prof.exceed[0].from >= 29000 && prof.exceed[0].to <= 36000, JSON.stringify(prof.exceed[0]));
    assert.ok(Math.abs(prof.exceed[0].peak - 4) < 0.05);
    assert.strictEqual(R.gradeProfile(g, p, { trainMax: 5 }).exceed.length, 0);
    assert.strictEqual(R.gradeProfile(g, p, {}).exceed.length, 0);
    // the other way round the climb becomes a descent
    const back = R.findPath(g, Object.assign(spotOn(g, "P3", 1), { dir: -1 }), spotOn(g, "P0", 0));
    const pb = R.gradeProfile(g, back, { trainMax: 3.1 });
    assert.ok(Math.abs(pb.maxDown + 4) < 0.05 && Math.abs(pb.maxUp - 3) < 0.05);
    assert.strictEqual(pb.exceed.length, 0, "3% up is not over a 3.1% train");
    assert.strictEqual(R.gradeBand(1), "gentle");
    assert.strictEqual(R.gradeBand(-2), "moderate");
    assert.strictEqual(R.gradeBand(3.5), "steep");
});

test("imperial units: feet below half a mile, miles above", () => {
    assert.strictEqual(R.fmtDist(30.48 * 100), "100 ft");
    assert.strictEqual(R.fmtDist(30.48 * 5280 * 2.5), "2.50 mi");
    assert.strictEqual(R.fmtFt(30.48 * 1234), "1,234 ft");
});

test("pass-through waypoint: steers the route onto the siding and stitches the hops", () => {
    // Main A-S1-M-S2-B, siding S1-C-D-S2. Dest on B; waypoint on C forces the siding.
    const toe1 = { x: 10000, y: 0 }, dir = { x: 1, y: 0 };
    const br1 = branchPoint(toe1, dir);
    const tracks = [
        piece("A", "Track", { x: 0, y: 0 }, toe1, { end1: "S1" }),
        rightSwitch("S1", toe1, dir, { start1: "A", end1: "M", end2: "C" }, 0),
        piece("M", "Track", { x: 11879, y: 0 }, { x: 30000, y: 0 }, { start1: "S1", end1: "S2" }),
        // S2 faces west so the siding trails in and the train continues east onto B
        rightSwitch("S2", { x: 31879, y: 0 }, { x: -1, y: 0 }, { start1: "B", end1: "M", end2: "D" }, 0),
        piece("B", "Track", { x: 31879, y: 0 }, { x: 50000, y: 0 }, { start1: "S2" }),
        piece("C", "Track", br1, { x: 20000, y: 3000 }, { start1: "S1", end1: "D" }),
        piece("D", "Track", { x: 20000, y: 3000 }, branchPoint({ x: 31879, y: 0 }, { x: -1, y: 0 }), { start1: "C", end1: "S2" }),
    ];
    const g = R.buildGraph(tracks);
    const from = { x: 2000, y: 0, hx: 1, hy: 0 };
    const direct = R.routeVia(g, from, { x: 45000, y: 0 }, { allowReverse: true });
    assert.ok(!direct.error, direct.error);
    assert.ok(direct.segments.some((s) => s.id === "M"), "without a waypoint the main is shorter");
    const via = R.routeVia(g, from, { x: 45000, y: 0 }, { allowReverse: true, waypoints: [{ x: 18000, y: 3000 }] });
    assert.ok(!via.error, via.error);
    assert.ok(via.segments.some((s) => s.id === "C"), "waypoint on the siding: " + via.segments.map((s) => s.id).join(","));
    assert.ok(via.segments.some((s) => s.id === "B"), "still reaches the destination");
    assert.strictEqual(via.legs.length, 1, "pass-through stays one driving leg");
    assert.ok(via.switches.length >= 2);
    const plan = R.switchPlan(via, () => 0);
    assert.ok(plan.switches.length >= 2);
    const prof = R.gradeProfile(g, via, {});
    assert.ok(prof.points.length >= 2);
    assert.ok(Math.abs(prof.length - via.length) < 200, "stitched profile length " + prof.length + " vs " + via.length);
    assertLegDrivable(g, via, "siding pass-through");
    assert.strictEqual(via.reversed, false);
});

test("stop-and-reverse waypoint: two driving legs, consist length sets the new leading end", () => {
    const tracks = [
        piece("A", "Track", { x: 0, y: 0 }, { x: 20000, y: 0 }, { end1: "B" }),
        piece("B", "Track", { x: 20000, y: 0 }, { x: 40000, y: 0 }, { start1: "A" }),
    ];
    const g = R.buildGraph(tracks);
    const from = { x: 5000, y: 0, hx: 1, hy: 0 };
    const rev = R.routeVia(g, from, { x: 8000, y: 0 }, {
        allowReverse: true, trainCm: 2000,
        waypoints: [{ x: 35000, y: 0, reverse: true }],
    });
    assert.ok(!rev.error, rev.error);
    assert.strictEqual(rev.legs.length, 2);
    assert.strictEqual(rev.legs[0].reverseAfter, true);
    assert.strictEqual(rev.legs[1].reverseAfter, false);
    assert.ok(rev.legs[0].length > 25000, "leg 1 runs out to the reverse point: " + rev.legs[0].length);
    // after reversing, the new leading end is 20 m back from the waypoint, then on to x=8000
    assert.ok(rev.legs[1].length > 20000 && rev.legs[1].length < 30000, "leg 2 length " + rev.legs[1].length);
    const back = R.walkBackFromEnd(g, rev.legs[0], 2000);
    assert.ok(back, "new leading end");
    assert.ok(Math.abs(back.x - 33000) < 50, "20 m back from the 350 m waypoint: " + back.x);
    assert.strictEqual(back.dir, -R.arriveDir(rev.legs[0]));
    assertLegDrivable(g, rev, "stop-and-reverse");
    assert.strictEqual(rev.legs[0].reversed, false, "first leg heads out to the reverse point");
    assert.strictEqual(rev.legs[1].reversed, false, "after the stop the new leading end heads out");
});

test("pass-through waypoint behind the train: loop keeps heading out; no mid-leg reverse", () => {
    const g = R.buildGraph(loopTracks());
    const from = { x: 20000, y: 0, hx: 1, hy: 0 };
    const via = R.routeVia(g, from, { x: 35000, y: 0 }, { allowReverse: true, trainCm: 2000, waypoints: [{ x: 2000, y: 0 }] });
    assert.ok(!via.error, via.error);
    assert.strictEqual(via.reversed, false, "goes around to the waypoint instead of backing up");
    assert.strictEqual(via.legs.length, 1);
    assert.ok(via.segments.some((s) => s.id === "L2"), "loop used: " + via.segments.map((s) => s.id).join(","));
    assertLegDrivable(g, via, "waypoint behind on a loop");
});

test("stop-and-reverse on a loop: first leg heads out; reverse is only between legs", () => {
    const g = R.buildGraph(loopTracks());
    const from = { x: 20000, y: 0, hx: 1, hy: 0 };
    const rev = R.routeVia(g, from, { x: 2000, y: 0 }, {
        allowReverse: true, trainCm: 2000,
        waypoints: [{ x: 35000, y: 0, reverse: true }],
    });
    assert.ok(!rev.error, rev.error);
    assert.strictEqual(rev.legs.length, 2);
    assert.strictEqual(rev.reversed, false);
    assert.strictEqual(rev.legs[0].reversed, false);
    assertLegDrivable(g, rev, "loop stop-and-reverse");
});

test("stitched waypoint route never starts by backing when a forward chain exists", () => {
    const g = R.buildGraph(loopTracks());
    const from = { x: 20000, y: 0, hx: 1, hy: 0 };
    const via = R.routeVia(g, from, { x: 2000, y: 0 }, { allowReverse: true, waypoints: [{ x: 35000, y: 0 }] });
    assert.ok(!via.error, via.error);
    assert.strictEqual(via.reversed, false);
    assertLegDrivable(g, via, "via ahead dest behind");
});

test("routeVia with no waypoints matches routeFrom", () => {
    const g = R.buildGraph(yard());
    const from = { x: 5000, y: 0, hx: 1, hy: 0 };
    const a = R.routeFrom(g, from, { x: 25000, y: 2700 }, { allowReverse: true });
    const b = R.routeVia(g, from, { x: 25000, y: 2700 }, { allowReverse: true });
    assert.ok(!a.error && !b.error);
    assert.deepStrictEqual(b.segments.map((s) => s.id), a.segments.map((s) => s.id));
    assert.strictEqual(b.legs.length, 1);
});

// ---- real snapshot ----
function snapshotPath() {
    if (process.env.RAILLINK_WORLD_TRACKS) return process.env.RAILLINK_WORLD_TRACKS;
    const appdata = process.env.APPDATA;
    if (!appdata) return null;
    // XZX-53: the bridge folder is %APPDATA%\RailLink (was %APPDATA%\RROxBridge); use whichever snapshot is newer.
    const cands = ["RailLink", "RROxBridge"].map((d) => path.join(appdata, d, "world_tracks.json")).filter((f) => fs.existsSync(f));
    cands.sort((a, b) => fs.statSync(b).mtimeMs - fs.statSync(a).mtimeMs);
    return cands[0] || path.join(appdata, "RailLink", "world_tracks.json");
}
const snap = snapshotPath();
const haveSnap = !!(snap && fs.existsSync(snap));

test("real world_tracks.json: builds, links, routes fast with smooth joints", { skip: haveSnap ? false : "no world_tracks.json snapshot" }, () => {
    const doc = JSON.parse(fs.readFileSync(snap, "utf8"));
    let t = process.hrtime.bigint();
    const g = R.buildGraph(doc);
    const buildMs = Number(process.hrtime.bigint() - t) / 1e6;
    assert.ok(g.splines.length > 100);
    assert.ok(buildMs < 500, "graph build " + buildMs.toFixed(1) + " ms");
    // every link is mutual and the joints coincide
    let worst = 0;
    g.splines.forEach((s) => Object.keys(s.ports).forEach((k) => {
        const p = s.ports[k];
        if (!p.link) return;
        const q = g.splines[p.link.spline].ports[p.link.key];
        assert.ok(q && q.link && q.link.spline === s.index && q.link.key === k, "mutual link " + s.id + " " + k);
        worst = Math.max(worst, Math.hypot(p.pos.x - q.pos.x, p.pos.y - q.pos.y));
    }));
    assert.ok(worst < 20, "worst joint mismatch " + worst.toFixed(1) + " cm");
    // many routes between spread-out pieces
    const N = 400;
    let found = 0, total = 0, maxMs = 0, maxAngle = 0;
    function dirAt(seg, end) {
        const geo = g.geoms[seg.geom].g, tt = end ? seg.tb : seg.ta, e = 1e-3;
        const a = R.curveAt(geo, Math.max(0, Math.min(1, tt - e))), b = R.curveAt(geo, Math.max(0, Math.min(1, tt + e)));
        let dx = b.x - a.x, dy = b.y - a.y;
        if (seg.tb < seg.ta) { dx = -dx; dy = -dy; }
        const l = Math.hypot(dx, dy) || 1;
        return [dx / l, dy / l];
    }
    for (let i = 0; i < N; i++) {
        const a = g.splines[(i * 7919) % g.splines.length].t, b = g.splines[(i * 104729 + 13) % g.splines.length].t;
        const ang = (i * 37) % 360 * Math.PI / 180;
        t = process.hrtime.bigint();
        const r = R.routeFrom(g, { x: a.x, y: a.y, hx: Math.cos(ang), hy: Math.sin(ang) }, { x: b.x, y: b.y }, { allowReverse: true });
        const ms = Number(process.hrtime.bigint() - t) / 1e6;
        total += ms; maxMs = Math.max(maxMs, ms);
        if (r.error) continue;
        found++;
        for (let k = 1; k < r.segments.length; k++) {
            const A = r.segments[k - 1], B = r.segments[k];
            if (A.length < 1 || B.length < 1) continue;
            const u = dirAt(A, true), v = dirAt(B, false);
            maxAngle = Math.max(maxAngle, Math.acos(Math.max(-1, Math.min(1, u[0] * v[0] + u[1] * v[1]))) * 180 / Math.PI);
        }
        const prof = R.gradeProfile(g, r, { trainMax: 2 });
        assert.ok(prof.points.length >= 2);
        assert.ok(Math.abs(prof.maxUp) < 30 && Math.abs(prof.maxDown) < 30, "sane grades");
        const plan = R.switchPlan(r, () => null);
        assert.strictEqual(plan.commands.length, plan.switches.length);
    }
    console.log("  snapshot: " + g.splines.length + " drivable pieces, build " + buildMs.toFixed(1) + " ms, " + found + "/" + N +
        " routed, avg " + (total / N).toFixed(2) + " ms, max " + maxMs.toFixed(1) + " ms, max joint turn " + maxAngle.toFixed(2) + " deg");
    assert.ok(found > N * 0.5, "most pieces are on the main network");
    assert.ok(total / N < 25, "average route time");
    assert.ok(maxAngle < 15, "no sharp turns / frog U-turns at joints (max " + maxAngle.toFixed(1) + " deg)");
});
