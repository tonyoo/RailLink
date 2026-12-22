// XZX-45 approach-time switch lining and shared-track priority, map side: node --test RRMap/tests/dispatch.test.js
// dispatch.js (route payload with switches / pieces, byte budget, world.dispatch helpers, manual warnings), the
// "Line switches as the train approaches" option, per-switch status, hold badge, shared-track lines, red manual
// warnings, watch / unwatch, reserved-section drawing, autopilot-ui payloads, and the bridge validation.
// Runs on a tiny fake DOM; never talks to a live bridge (temp folders only).
"use strict";
const test = require("node:test");
const assert = require("node:assert");
const fs = require("fs");
const os = require("os");
const path = require("path");
const R = require("../public/route.js");
const AP = require("../public/autopilot.js");
const D = require("../public/dispatch.js");
const makeBridge = require("../bridge.js");

// yard with hex ids: AA ->(toe) 5E -> end1 BB (through, state 0) / end2 CC (diverging, state 1)
function piece(id, type, a, b, conn, extra) {
    const tan = { x: b.x - a.x, y: b.y - a.y, z: 0 };
    return Object.assign({ id: id, type: type, "class": "BP_SplineTrack_914_" + type, switch: false,
        start: { x: a.x, y: a.y, z: 0 }, end: { x: b.x, y: b.y, z: 0 }, start_tangent: tan, end_tangent: tan,
        connections: Object.assign({ start1: null, end1: null, end2: null, end3: null }, conn) }, extra || {});
}
function yard() {
    const toe = { x: 10000, y: 0 };
    const br = { x: 10000 + 1863, y: 185 };
    return { tracks: [
        piece("AA", "Track", { x: 0, y: 0 }, toe, { end1: "5E" }),
        piece("5E", "Switch", toe, { x: 11879, y: 0 }, { start1: "AA", end1: "BB", end2: "CC" },
            { "class": "BP_SplineTrack_914_switch_right_C", switch: true, state: 0, max_state: 1 }),
        piece("BB", "Track", { x: 11879, y: 0 }, { x: 30000, y: 0 }, { start1: "5E" }),
        piece("CC", "Track", br, { x: 30000, y: 3000 }, { start1: "5E" }),
    ] };
}
function trainCars(prefix, x) {
    return [
        { id: prefix + "A", loco: true, x: x, y: 0, z: 0, mass_kg: 50000 },
        { id: prefix + "B", x: x - 1200, y: 0, z: 0, mass_kg: 20000 },
    ];
}
function routeOf(cars, dest, state) {
    const g = R.buildGraph(yard());
    const res = R.routeFrom(g, { x: cars[0].x, y: cars[0].y, hx: 1, hy: 0 }, dest, { allowReverse: false });
    assert.ok(!res.error, res.error);
    return { flip: false, dest: { x: dest.x, y: dest.y, label: "x" }, result: res, profile: R.gradeProfile(g, res, {}),
        plan: R.switchPlan(res, () => (state == null ? 0 : state), (id) => id) };
}
function withBridge(fn) {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), "rr-ap45-"));
    try { return fn(makeBridge(dir)); } finally { fs.rmSync(dir, { recursive: true, force: true }); }
}

test("payload: pieces and switches along the sent polyline, head / train length, head car, sig", () => {
    const cars = trainCars("1", 4000);
    const rt = routeOf(cars, { x: 25000, y: 2700 });
    const b = D.buildRoute({ route: rt, cars: cars, loco: cars[0] });
    assert.ok(!b.error, b.error);
    const a = b.args;
    assert.deepStrictEqual(a.pieces.map((p) => p[0]), ["AA", "5E", "CC"]);
    assert.strictEqual(a.head_cm, 0, "loco is the routed end");
    assert.strictEqual(a.train_cm, 1200);
    assert.strictEqual(a.head_car, "1A");
    assert.strictEqual(a.line_ahead, true);
    // pieces start at the train and follow each other
    assert.ok(Math.abs(a.pieces[0][1]) < 5, "first piece starts at the head: " + a.pieces[0][1]);
    for (let i = 0; i + 1 < a.pieces.length; i++) {
        assert.ok(a.pieces[i][1] < a.pieces[i][2]);
        assert.ok(Math.abs(a.pieces[i][2] - a.pieces[i + 1][1]) < 5, "contiguous");
    }
    assert.ok(Math.abs(a.pieces[0][2] - 6000) < 50, "toe 60 m ahead: " + a.pieces[0][2]);
    // the switch: id, required leg, span = its piece, footprint toe + 2 legs
    assert.strictEqual(a.switches.length, 1);
    const s = a.switches[0];
    assert.deepStrictEqual([s[0], s[1], s[2], s[3]], ["5E", 1, a.pieces[1][1], a.pieces[1][2]]);
    assert.strictEqual(s[4].length, 6);
    assert.deepStrictEqual(s[4].slice(0, 2), [10000, 0]);
    // the polyline ends at the destination and is as long as the last piece's end
    assert.ok(Math.abs(b.totalCm - a.pieces[2][2]) < 5);
    // sig: stable, and different for another route
    assert.strictEqual(D.buildRoute({ route: rt, cars: cars, loco: cars[0] }).args.sig, a.sig);
    const other = D.buildRoute({ route: routeOf(cars, { x: 25000, y: 0 }), cars: cars, loco: cars[0] });
    assert.notStrictEqual(other.args.sig, a.sig);
    assert.match(a.sig, /^[0-9a-z]{1,64}$/);
    // loco at the back: chain from the loco to the routed end comes first
    const back = [cars[1], cars[0]].map((c) => Object.assign({}, c));
    back[0].x = 4000; back[1].x = 2800; back[0].loco = false; back[1].loco = true;
    const bb = D.buildRoute({ route: routeOf(back, { x: 25000, y: 2700 }), cars: back, loco: back[1] });
    assert.strictEqual(bb.args.head_cm, 1200);
    assert.ok(Math.abs(bb.args.pieces[0][1] - 1200) < 5, "pieces measured from the loco");
    assert.strictEqual(bb.args.head_car, back[0].id);
});

test("payload: refusals and a long route fitted under the inbox byte budget", () => {
    const cars = trainCars("1", 4000);
    assert.match(D.buildRoute({ route: { result: { error: "x" } }, cars: cars, loco: cars[0] }).error, /trace a route/);
    const rt = routeOf(cars, { x: 25000, y: 2700 });
    const backCars = trainCars("1", 4000);
    const gBack = R.buildGraph(yard());
    const backRes = R.routeFrom(gBack, { x: backCars[0].x, y: backCars[0].y, hx: 1, hy: 0 }, { x: 500, y: 0 }, { allowReverse: true, trainCm: 1200 });
    assert.ok(!backRes.error && backRes.reversed, backRes.error || "expected a backing route");
    const backRt = { flip: false, dest: { x: 500, y: 0 }, result: backRes, profile: R.gradeProfile(gBack, backRes, {}),
        plan: R.switchPlan(backRes, () => 0, (id) => id) };
    const backPay = D.buildRoute({ route: backRt, cars: backCars, loco: backCars[0] });
    assert.ok(!backPay.error, backPay.error);
    assert.strictEqual(backPay.args.head_car, "1B", "backing: head car is the rear of the train");
    assert.ok(backPay.args.head_cm > 1000, "chain from the loco to the backing end");
    assert.match(D.buildRoute({ route: rt, cars: cars, loco: { id: "FF" } }).error, /not in the routed train/);
    assert.match(D.buildRoute({ route: rt, cars: [], loco: null }).error, /not in the current snapshot/);
    // synthetic long wiggly route: 4000 profile points over 250 pieces, 120 switches
    const pts = [], segs = [], sws = [], plan = [];
    for (let i = 0; i < 4000; i++) {
        const si = Math.floor(i / 16);
        pts.push({ d: i * 500, x: 10000 + i * 500, y: Math.sin(i / 7) * 3000, z: Math.cos(i / 11) * 500, seg: si });
    }
    for (let si = 0; si < 250; si++) {
        segs.push({ id: (0x10000 + si).toString(16).toUpperCase(), kind: si % 2 ? "switch" : "track" });
        if (si % 2 && sws.length < 120) {
            const id = (0x10000 + si).toString(16).toUpperCase();
            sws.push({ id: id, segment: si, required: si % 3 === 0 ? 1 : 0, fp: [1, 2, 3, 4, 5, 6] });
            plan.push({ id: id, cmdId: id, required: si % 3 === 0 ? 1 : 0 });
        }
    }
    const big = { result: { segments: segs, switches: sws, reversed: false }, plan: { switches: plan, conflicts: [], misaligned: [] }, profile: { points: pts } };
    const lc = [{ id: "9A", loco: true, x: 9000, y: 0 }];
    const b = D.buildRoute({ route: big, cars: lc, loco: lc[0], extraBytes: 260 });
    assert.ok(!b.error, b.error);
    assert.ok(b.bytes <= D.BYTES_MAX, "bytes " + b.bytes);
    assert.strictEqual(b.args.pieces.length, 250);
    assert.strictEqual(b.args.switches.length, 120);
    // the bridge takes it and the inbox line fits
    const built = AP.buildAutoStop({ route: big, cars: lc, loco: lc[0], targetMs: 8, dispatch: true });
    assert.ok(!built.error, built.error);
    withBridge((br) => {
        const cmd = br.buildCommand({ cmd: "autopilot", args: built.args });
        assert.ok(JSON.stringify(cmd).length < 16384, "inbox line " + JSON.stringify(cmd).length);
        assert.strictEqual(cmd.args.switches.length, 120);
        assert.strictEqual(cmd.args.pieces.length, 250);
    });
});

test("auto-stop with lining as the train approaches: misaligned switches allowed; off: refused like before", () => {
    const cars = trainCars("1", 4000);
    const rt = routeOf(cars, { x: 25000, y: 2700 }, 0);   // needs 5E = 1, it is 0
    assert.strictEqual(rt.plan.misaligned.length, 1);
    assert.match(AP.buildAutoStop({ route: rt, cars: cars, loco: cars[0], targetMs: 8 }).error, /lined against/, "old build: refused");
    assert.match(AP.buildAutoStop({ route: rt, cars: cars, loco: cars[0], targetMs: 8, dispatch: true, lineAhead: false }).error, /lined against/);
    const ok = AP.buildAutoStop({ route: rt, cars: cars, loco: cars[0], targetMs: 8, dispatch: true });
    assert.ok(!ok.error, ok.error);
    assert.strictEqual(ok.args.mode, "auto_stop");
    assert.strictEqual(ok.args.line_ahead, true);
    assert.strictEqual(ok.switches, 1);
    assert.deepStrictEqual(ok.args.switches[0].slice(0, 2), ["5E", 1]);
    assert.ok(Math.abs(ok.args.stop_cm - ok.args.pieces[2][2]) < 5, "stops where the route ends");
    withBridge((br) => {
        const c = br.buildCommand({ cmd: "autopilot", args: ok.args });
        assert.strictEqual(c.args.line_ahead, true);
        assert.strictEqual(c.args.head_car, "1A");
        assert.deepStrictEqual(c.args.pieces.map((p) => p[0]), ["AA", "5E", "CC"]);
    });
    // without dispatch the payload has no switch / piece fields (older RRWorld builds)
    const rt2 = routeOf(cars, { x: 25000, y: 0 }, 0);
    const old = AP.buildAutoStop({ route: rt2, cars: cars, loco: cars[0], targetMs: 8 });
    assert.ok(!old.error && old.args.switches === undefined && old.args.pieces === undefined);
});

test("cruise with the train's route, and the watch / line_ahead builders", () => {
    const cars = trainCars("1", 4000);
    const rt = routeOf(cars, { x: 25000, y: 2700 }, 0);
    const c = AP.buildCruise("1A", 8, undefined, { route: rt, cars: cars, loco: cars[0], lineAhead: false });
    assert.ok(!c.error && c.route);
    assert.strictEqual(c.args.mode, "cruise");
    assert.strictEqual(c.args.line_ahead, false);
    assert.ok(c.args.points.length >= 2 && c.args.switches.length === 1);
    assert.deepStrictEqual(AP.buildCruise("1A", 8).args, { action: "engage", id: "1A", mode: "cruise", target_ms: 8 }, "plain cruise unchanged");
    const w = D.buildWatch({ route: rt, cars: cars, lead: cars[0] });
    assert.ok(!w.error, w.error);
    assert.strictEqual(w.args.action, "watch");
    assert.strictEqual(w.args.id, "1A");
    assert.strictEqual(w.args.line_ahead, undefined);
    assert.strictEqual(w.args.head_cm, 0);
    assert.deepStrictEqual(D.buildLineAhead("1A", false).args, { action: "line_ahead", id: "1A", enabled: false });
    assert.match(D.buildLineAhead("", true).error, /no locomotive/);
    assert.match(D.buildLineAhead("1A", "yes").error, /true or false/);
    withBridge((br) => {
        assert.strictEqual(br.buildCommand({ cmd: "autopilot", args: c.args }).args.mode, "cruise");
        const wc = br.buildCommand({ cmd: "autopilot", args: w.args }).args;
        assert.strictEqual(wc.action, "watch");
        assert.strictEqual(wc.pieces.length, 3);
    });
});

test("bridge: line_ahead / watch / unwatch and malformed switches / pieces", () => {
    withBridge((b) => {
        const cmd = (args) => b.buildCommand({ cmd: "autopilot", args: args }).args;
        assert.deepStrictEqual(cmd({ action: "line_ahead", id: "ab12", enabled: true }), { action: "line_ahead", id: "AB12", enabled: true });
        assert.throws(() => cmd({ action: "line_ahead", id: "ab12", enabled: "on" }), /enabled/);
        assert.deepStrictEqual(cmd({ action: "unwatch", id: "ab12" }), { action: "unwatch", id: "AB12" });
        const pts = [[0, 0, 0], [1000, 0, 0]];
        assert.throws(() => cmd({ action: "watch", id: "ab12", points: pts }), /pieces/);
        assert.throws(() => cmd({ action: "watch", id: "ab12", points: pts, pieces: [] }), /pieces/);
        const w = cmd({ action: "watch", id: "ab12", points: pts, pieces: [["aa", 0, 500]], head_car: "c1", sig: "abc" });
        assert.deepStrictEqual(w.pieces, [["AA", 0, 500]]);
        assert.strictEqual(w.head_car, "C1");
        const eng = { action: "engage", id: "ab12", mode: "auto_stop", target_ms: 5, points: pts, stop_cm: 900 };
        assert.throws(() => cmd(Object.assign({}, eng, { switches: [["5e", 9, 0, 10]] })), /switch state/);
        assert.throws(() => cmd(Object.assign({}, eng, { switches: [["5e", 1, 0]] })), /route switch/);
        assert.throws(() => cmd(Object.assign({}, eng, { switches: [["5e", 1, 0, 10, [1, 2, 3]]] })), /footprint/);
        assert.throws(() => cmd(Object.assign({}, eng, { switches: [["5e", 1, 0, "x"]] })), /distance/);
        assert.throws(() => cmd(Object.assign({}, eng, { pieces: [["aa", 0]] })), /route piece/);
        assert.throws(() => cmd(Object.assign({}, eng, { line_ahead: "yes" })), /line_ahead/);
        assert.throws(() => cmd(Object.assign({}, eng, { sig: "a b" })), /sig/);
        assert.throws(() => cmd(Object.assign({}, eng, { head_cm: -1 })), /head_cm/);
        const ok = cmd(Object.assign({}, eng, { switches: [["5e", 1, 0, 10, [1, 2, 3, 4]]], pieces: [["aa", 0, 10]], line_ahead: false, train_cm: 1200 }));
        assert.deepStrictEqual(ok.switches, [["5E", 1, 0, 10, [1, 2, 3, 4]]]);
        assert.strictEqual(ok.line_ahead, false);
        assert.strictEqual(ok.train_cm, 1200);
    });
});

// ---- world.dispatch as RRWorld writes it
const WORLD_D = {
    enabled: true,
    sections: [{ id: 1, pieces: ["AA", "5E"], holder: "2A", holder_manual: true, waiting: ["1A"], unheld: [] }],
    trains: [
        { id: "1A", manual: false, line_ahead: true, sig: "s1", hold_for: "2A", hold_reason: "holding short for Loco 2A", hold_cm: 2000, window_cm: 15000,
            switches: [{ id: "5E", state: 1, status: "holding", why: "reserved by Loco 2A", ahead_cm: 5000 }] },
        { id: "2A", manual: true, line_ahead: false, sig: "s2", switches: [] },
    ],
    watches: [{ id: "2A", sig: "s2", parked: false }],
};

test("world.dispatch helpers: train entry, switch status, section lines, hold text", () => {
    const w = { dispatch: WORLD_D };
    assert.strictEqual(D.trainEntry(w, ["1B", "1A"]).id, "1A");
    assert.strictEqual(D.trainEntry(w, ["9A"]), null);
    assert.strictEqual(D.trainEntry({}, ["1A"]), null);
    const st = D.switchStatus(D.trainEntry(w, ["1A"]));
    assert.strictEqual(D.statusText(st["5E"]), "holding (reserved by Loco 2A)");
    assert.strictEqual(D.statusText({ status: "pending" }), "pending");
    assert.strictEqual(D.statusText({ status: "lined" }), "lined");
    assert.strictEqual(D.statusText({ status: "on it" }), "train on it");
    const nameOf = (id) => "Loco " + id;
    const l1 = D.sectionLines(w, ["1A", "1B"], nameOf);
    assert.strictEqual(l1.length, 1);
    assert.strictEqual(l1[0].text, "Holding short for Loco 2A (2 shared track pieces)");
    assert.strictEqual(l1[0].cls, "wait");
    const l2 = D.sectionLines(w, ["2A"], nameOf);
    assert.strictEqual(l2[0].text, "Has the shared track (2 shared track pieces); Loco 1A holding short");
    assert.strictEqual(D.sectionLines(w, ["3A"], nameOf).length, 0);
    const w3 = { dispatch: { sections: [{ id: 2, pieces: ["CC"], holder: "1A", waiting: [], unheld: ["3A"] }] } };
    assert.strictEqual(D.sectionLines(w3, ["3A"], nameOf)[0].text, "Loco 1A has the shared track (1 shared track piece); Loco 3A not on autopilot (can't be held)");
    assert.strictEqual(D.sectionLines(w3, ["3A"], nameOf)[0].cls, "conflict");
    assert.strictEqual(D.holdText({ active: true, holding_for: "2A" }, nameOf), "Holding short for Loco 2A");
    assert.strictEqual(D.holdText({ active: true, hold_reason: "holding short of switch 1: occupied" }, nameOf), "Holding short of switch 1: occupied");
    assert.strictEqual(D.holdText({ active: false, holding_for: "2A" }, nameOf), "");
    assert.strictEqual(D.holdText({ active: true }, nameOf), "");
    assert.ok(D.isWatched(w, "2a", "s2") && !D.isWatched(w, "2A", "other") && D.isWatched(w, "2A"));
});

test("manual warnings: a train not on autopilot sharing track with one that is, on both routes", () => {
    const a = routeOf(trainCars("1", 4000), { x: 25000, y: 2700 });
    const b = routeOf(trainCars("2", 8000), { x: 25000, y: 0 });
    const c = routeOf([{ id: "3A", x: 20000, y: 1700 }], { x: 28000, y: 2800 });
    const infos = [
        { key: 1, ids: ["1A", "1B"], name: "Loco 1A", auto: true, result: a.result },
        { key: 2, ids: ["2A", "2B"], name: "Loco 2A", auto: false, result: b.result },
    ];
    let w = D.manualWarnings(infos, {}, R);
    assert.deepStrictEqual(w[1], ["Loco 1A has the shared track; Loco 2A is not on autopilot and can't be held"]);
    assert.deepStrictEqual(w[2], w[1]);
    // the manual train holds the section (it is on it / closer): the autopilot train holds short
    w = D.manualWarnings(infos, { dispatch: WORLD_D }, R);
    assert.deepStrictEqual(w[1], ["Loco 2A has the shared track; it is not on autopilot and can't be held (Loco 1A holds short)"]);
    // both on autopilot, or both manual, or no shared track: no warning
    assert.deepStrictEqual(D.manualWarnings(infos.map((i) => Object.assign({}, i, { auto: true })), {}, R), {});
    assert.deepStrictEqual(D.manualWarnings(infos.map((i) => Object.assign({}, i, { auto: false })), {}, R), {});
    const far = [infos[0], { key: 3, ids: ["3A"], name: "Loco 3A", auto: false, result: R.routeFrom(R.buildGraph(yard()), { x: 20000, y: 0, hx: 1, hy: 0 }, { x: 28000, y: 0 }, {}) }];
    assert.ok(c && far[1].result && !far[1].result.error);
    assert.deepStrictEqual(D.manualWarnings([far[0], { key: 3, ids: ["3A"], name: "Loco 3A", auto: false, result: { segments: [{ id: "77" }], switches: [] } }], {}, R), {});
});

// ---- fake DOM rich enough for route-ui.js and autopilot-ui.js

// XZX-50: a route that comes back through the same switch (balloon loop): one switch row per pass with that pass's leg
function loopRoute() {
    // segments: AA stem, 5E pass 1 (leg 0), LL loop, 5E pass 2 (leg 1, back to the toe), AA stem again
    const pts = [], segLen = [6000, 1900, 30000, 1900, 6000];
    let d = 0;
    segLen.forEach((L, si) => { for (let k = 0; k <= 10; k++) { if (si > 0 && k === 0) continue; pts.push({ d: d + L * k / 10, x: 4000 + d + L * k / 10, y: 0, z: 0, seg: si }); } d += L; });
    const segs = [{ id: "AA" }, { id: "5E" }, { id: "LL" }, { id: "5E" }, { id: "AA" }];
    const sws = [{ id: "5E", segment: 1, required: 0, fp: [10000, 0, 11900, 0, 11900, 185] }, { id: "5E", segment: 3, required: 1, fp: [10000, 0, 11900, 0, 11900, 185] }];
    return { result: { segments: segs, switches: sws, reversed: false }, profile: { points: pts },
        plan: { switches: [{ id: "5E", cmdId: "5E", required: 0, current: 0, aligned: true }], conflicts: [{ id: "5E", states: [0, 1] }], misaligned: [] } };
}
test("XZX-50: a loop back through the same switch: a row per pass (its own leg, in route order); refused only without lining", () => {
    const cars = trainCars("1", 4000);
    const rt = loopRoute();
    const b = D.buildRoute({ route: rt, cars: cars, loco: cars[0] });
    assert.ok(!b.error, b.error);
    const sw = b.args.switches;
    assert.strictEqual(sw.length, 2, "one row per pass");
    assert.deepStrictEqual(sw.map((s) => [s[0], s[1]]), [["5E", 0], ["5E", 1]]);
    assert.ok(sw[0][2] < sw[0][3] && sw[0][3] < sw[1][2] && sw[1][2] < sw[1][3], "route order: " + JSON.stringify(sw.map((s) => s.slice(0, 4))));
    assert.ok(Math.abs((sw[1][2] - sw[0][3]) - 30000) < 50, "the loop between the passes: " + (sw[1][2] - sw[0][3]));
    // the switch piece spans both passes; the stem piece too
    const p5e = b.args.pieces.filter((p) => p[0] === "5E")[0];
    assert.ok(p5e[1] === sw[0][2] && p5e[2] === sw[1][3]);
    // sig differs from the same route used on one leg only
    const one = loopRoute(); one.result.switches[1].required = 0; one.plan.conflicts = [];
    assert.notStrictEqual(D.buildRoute({ route: one, cars: cars, loco: cars[0] }).args.sig, b.args.sig);
    // autopilot without lining: refused like before; a watched manual train: fine
    assert.match(D.buildRoute({ route: rt, cars: cars, loco: cars[0], lineAhead: false }).error, /twice in different directions/);
    assert.ok(!D.buildWatch({ route: rt, cars: cars }).error);
    // auto-stop: allowed with dispatch + lining, refused otherwise
    const ok = AP.buildAutoStop({ route: rt, cars: cars, loco: cars[0], targetMs: 8, dispatch: true });
    assert.ok(!ok.error, ok.error);
    assert.strictEqual(ok.switches, 2);
    assert.match(AP.buildAutoStop({ route: rt, cars: cars, loco: cars[0], targetMs: 8, dispatch: true, lineAhead: false }).error, /twice/);
    assert.match(AP.buildAutoStop({ route: rt, cars: cars, loco: cars[0], targetMs: 8 }).error, /twice/);
    const cr = AP.buildCruise("1A", 8, undefined, { route: rt, cars: cars, loco: cars[0] });
    assert.ok(!cr.error, cr.error);
    assert.strictEqual(cr.switches, 2);
});
test("XZX-50: switch status of a switch used twice: the first pass not yet behind the train", () => {
    const e = { switches: [{ id: "5E", status: "passed", occ: 1 }, { id: "5E", status: "holding", why: "the train is still on it", occ: 2 }, { id: "6F", status: "lined", occ: 1 }] };
    const st = D.switchStatus(e);
    assert.strictEqual(st["5E"].occ, 2);
    assert.strictEqual(st["5E"].status, "holding");
    const e2 = { switches: [{ id: "5E", status: "on it", occ: 1 }, { id: "5E", status: "pending", occ: 2 }] };
    assert.strictEqual(D.switchStatus(e2)["5E"].occ, 1);
});

function fakeDom() {
    function node(tag) {
        const n = { tagName: String(tag).toUpperCase(), children: [], className: "", attrs: {}, listeners: {}, disabled: false,
            hidden: false, style: {}, _text: "", id: "",
            get textContent() { return this._text + this.children.map((c) => c.textContent).join(""); },
            set textContent(v) { this._text = String(v); this.children = []; },
            appendChild(c) { this.children.push(c); c.parent = this; return c; },
            insertBefore(c, ref) { const i = this.children.indexOf(ref); if (i < 0) this.children.push(c); else this.children.splice(i, 0, c); c.parent = this; return c; },
            setAttribute(k, v) { this.attrs[k] = String(v); }, getAttribute(k) { return this.attrs[k]; },
            addEventListener(k, fn) { this.listeners[k] = fn; },
            contains(x) { let p = x; while (p) { if (p === this) return true; p = p.parent; } return false; },
            querySelector() { return null; },
            get firstChild() { return this.children[0] || null; },
            classList: { toggle() {}, add() {}, remove() {} } };
        return n;
    }
    const body = node("body");
    return { createElement: node, createElementNS: (ns, t) => node(t), body: body, getElementById: () => null,
        activeElement: null, addEventListener() {} };
}
function all(n, pred, out) {
    out = out || [];
    if (pred(n)) out.push(n);
    (n.children || []).forEach((c) => all(c, pred, out));
    return out;
}
function btn(n, re) { return all(n, (x) => x.tagName === "BUTTON").filter((b) => re.test(b.textContent))[0]; }
function frames() {
    const list = [
        { id: "1A", loco: true, x: 4000, y: 0, coupled_rear: "1B" }, { id: "1B", x: 2800, y: 0, coupled_front: "1A" },
        { id: "2A", loco: true, x: 8000, y: 0, coupled_rear: "2B" }, { id: "2B", x: 6800, y: 0, coupled_front: "2A" },
    ];
    const byId = {};
    list.forEach((f) => { byId[f.id] = f; });
    const consistOf = (f) => {
        const seen = { [f.id]: true }, cars = [f];
        for (const key of ["coupled_front", "coupled_rear"]) {
            let cur = f;
            while (cur[key] && byId[cur[key]] && !seen[cur[key]]) { cur = byId[cur[key]]; seen[cur.id] = true; cars.push(cur); }
        }
        cars.sort((a, b) => b.x - a.x);
        return { cars, lead: cars[0] };
    };
    return { list, frameById: (id) => byId[id] || null, consistOf };
}
function fakeCtx() {
    const strokes = [];
    const ctx = { lineWidth: 1, strokeStyle: "", fillStyle: "", globalAlpha: 1, font: "", textAlign: "", textBaseline: "", lineCap: "", lineJoin: "",
        save() {}, restore() {}, beginPath() {}, moveTo() {}, lineTo() {}, closePath() {}, arc() {}, setLineDash() {},
        stroke() { strokes.push(this.strokeStyle + "@" + this.lineWidth); }, fill() {}, fillText() {} };
    return { ctx, strokes };
}
async function loadRouteUi(opts) {
    opts = opts || {};
    const src = fs.readFileSync(path.join(__dirname, "..", "public", "route-ui.js"), "utf8");
    const doc = fakeDom();
    const win = { RailRoute: R, RailAutopilot: AP, RailDispatch: opts.noDispatch ? undefined : D, confirm: () => true };
    const me = opts.me || { local: true };
    const fetchStub = () => Promise.resolve({ ok: true, json: () => Promise.resolve(me) });
    new Function("window", "document", "fetch", "setInterval", src)(win, doc, fetchStub, () => 0);
    const t = frames();
    const world = { t: 100, host: true, features: { autopilot: true, engines: true, switches: true, dispatch: opts.noDispatch ? undefined : true },
        frames: t.list, switches: [{ id: "5E", spline_id: "5E", state: 0 }], autopilots: [] };
    const sent = [], hints = [];
    const c = fakeCtx();
    const ui = win.RailRouteUI.create({
        ctx: c.ctx, worldToScreen: (x, y) => ({ sx: x / 100, sy: -y / 100 }), screenToWorld: (sx, sy) => ({ x: sx * 100, y: -sy * 100 }),
        getTracks: () => yard(), getWorld: () => world, getSelection: () => null,
        frameById: t.frameById, frameTitle: (f) => "Loco " + f.id, consistOf: t.consistOf, summarizeTraction: null,
        hitAt: () => null, canCommand: () => true, features: () => world.features,
        sendCommand: (cmd, args, o) => { sent.push({ cmd, args }); if (o && o.onAck) o.onAck({ ok: true }); return Promise.resolve({}); },
        setHint: (h) => hints.push(h), redraw() {}, routeExtras: null, onRouteClear() {}, onRoutesClear() {}, routeStatus: null,
    });
    await new Promise((r) => setImmediate(r));
    await new Promise((r) => setImmediate(r));
    const panel = doc.body.children.filter((n) => n.tagName === "ASIDE")[0];
    return { ui, doc, panel, world, sent, hints, c };
}
const byId = (n, id) => all(n, (x) => x.id === id)[0];

test("route-ui: the option is off-limits for a train not on autopilot (note), the Line button still works", async () => {
    const h = await loadRouteUi();
    assert.ok(h.ui.routeTo("1A", 25000, 2700, "C spur"));
    const opt = byId(h.panel, "route-ahead");
    assert.ok(opt, "option shown");
    assert.strictEqual(opt.textContent, "Line switches as the train approaches: ON", "default ON");
    assert.strictEqual(opt.disabled, true);
    assert.ok(all(h.panel, (n) => /ds-note/.test(n.className) && /Not on autopilot/.test(n.textContent)).length === 1);
    const lb = byId(h.panel, "route-line");
    assert.strictEqual(lb.textContent, "Line 1 switch");
    assert.strictEqual(lb.disabled, false);
    // older RRWorld (no features.dispatch): no option at all
    const h2 = await loadRouteUi({ noDispatch: true });
    h2.ui.routeTo("1A", 25000, 2700, "C spur");
    assert.strictEqual(byId(h2.panel, "route-ahead"), undefined);
});

test("route-ui: on autopilot: option toggles line_ahead, switch statuses, hold badge, shared-track line, Line button waits", async () => {
    const h = await loadRouteUi();
    h.world.autopilots = [{ active: true, id: "1A", mode: "auto_stop", has_route: true, line_ahead: true, phase: "holding", holding_for: "2A", hold_cm: 2000 }];
    h.world.dispatch = WORLD_D;
    h.ui.routeTo("2A", 25000, 0, "B yard");
    h.ui.routeTo("1A", 25000, 2700, "C spur");
    const opt = byId(h.panel, "route-ahead");
    assert.strictEqual(opt.disabled, false);
    assert.strictEqual(opt.textContent, "Line switches as the train approaches: ON");
    const li = all(h.panel, (n) => n.tagName === "LI")[0];
    assert.match(li.textContent, /holding \(reserved by Loco 2A\)$/);
    assert.match(li.className, /ds-holding/);
    assert.ok(all(h.panel, (n) => /ds-hold/.test(n.className) && n.textContent === "Holding short for Loco 2A").length === 1, "hold badge");
    const line = all(h.panel, (n) => /ds-line/.test(n.className))[0];
    assert.strictEqual(line.textContent, "Holding short for Loco 2A (2 shared track pieces)");
    assert.strictEqual(line.style.borderLeftColor, h.ui.routes()[0].color, "holder's colour");
    const lb = byId(h.panel, "route-line");
    assert.strictEqual(lb.disabled, true, "the autopilot lines them as the train approaches");
    // red warning on both routes: 2A is not on autopilot
    const warn = (p) => all(p, (n) => /ds-manual/.test(n.className)).map((n) => n.textContent);
    assert.deepStrictEqual(warn(h.panel), ["Loco 2A has the shared track; it is not on autopilot and can't be held (Loco 1A holds short)"]);
    h.ui.focus(h.ui.routes()[0]);
    assert.strictEqual(warn(h.panel).length, 1);
    h.ui.focus(h.ui.routes()[1]);
    // toggle
    byId(h.panel, "route-ahead").listeners.click();
    assert.deepStrictEqual(h.sent.filter((c) => c.args.action === "line_ahead").map((c) => c.args), [{ action: "line_ahead", id: "1A", enabled: false }]);
    // the game reports it off: the button follows, the Line button is usable again
    h.world.autopilots[0].line_ahead = false;
    h.ui.render();
    assert.strictEqual(byId(h.panel, "route-ahead").textContent, "Line switches as the train approaches: OFF");
    assert.strictEqual(byId(h.panel, "route-line").disabled, false);
});

test("route-ui: watch for a manual train while an autopilot train drives a route; rate limited; unwatch on clear", async () => {
    const h = await loadRouteUi();
    h.ui.routeTo("2A", 25000, 0, "B yard");
    h.ui.routeTo("1A", 25000, 2700, "C spur");
    h.ui.syncWatches();
    assert.strictEqual(h.sent.length, 0, "no autopilot train with a route: nothing to watch");
    h.world.autopilots = [{ active: true, id: "1A", mode: "auto_stop", has_route: true, line_ahead: true, phase: "cruising" }];
    h.ui.syncWatches();
    const w = h.sent.filter((c) => c.args.action === "watch");
    assert.strictEqual(w.length, 1, "only the manual train");
    assert.strictEqual(w[0].args.id, "2A");
    assert.deepStrictEqual(w[0].args.pieces.map((p) => p[0]), ["AA", "5E", "BB"]);
    assert.strictEqual(w[0].args.head_car, "2A");
    h.ui.syncWatches();
    assert.strictEqual(h.sent.filter((c) => c.args.action === "watch").length, 1, "rate limited");
    // the game confirms the watch: no resend even after the limit
    h.world.dispatch = { enabled: true, sections: [], trains: [], watches: [{ id: "2A", sig: w[0].args.sig }] };
    h.ui.routes()[0].watchAt = 0;
    h.ui.syncWatches();
    assert.strictEqual(h.sent.filter((c) => c.args.action === "watch").length, 1);
    // clearing the manual train's route: unwatch
    h.ui.focus(h.ui.routes()[0]);
    h.ui.clear();
    assert.deepStrictEqual(h.sent.filter((c) => c.args.action === "unwatch").map((c) => c.args), [{ action: "unwatch", id: "2A" }]);
    // view-only links never send
    const v = await loadRouteUi({ me: { local: false, role: "view" } });
    v.world.autopilots = [{ active: true, id: "1A", mode: "auto_stop", has_route: true }];
    v.ui.routeTo("2A", 25000, 0, "B yard");
    v.ui.syncWatches();
    assert.strictEqual(v.sent.length, 0);
});

test("route-ui: reserved section drawn in the holder's colour, hold-short marker", async () => {
    const h = await loadRouteUi();
    h.world.autopilots = [{ active: true, id: "1A", mode: "auto_stop", has_route: true, line_ahead: true, phase: "holding", holding_for: "2A", hold_cm: 2000 }];
    h.world.dispatch = WORLD_D;
    h.ui.routeTo("2A", 25000, 0, "B yard");
    h.ui.routeTo("1A", 25000, 2700, "C spur");
    const holderColor = h.ui.routes()[0].color;
    h.c.strokes.length = 0;
    h.ui.drawPath();
    assert.ok(h.c.strokes.includes(holderColor + "@7"), "reserved pieces: " + h.c.strokes.join(","));
    h.c.strokes.length = 0;
    h.ui.drawMarks();
    assert.ok(h.c.strokes.includes("#ff4a4a@4"), "hold-short bar: " + h.c.strokes.join(","));
    // nothing reserved: no section strokes
    h.world.dispatch = { enabled: true, sections: [], trains: [] };
    h.c.strokes.length = 0;
    h.ui.drawPath();
    assert.ok(!h.c.strokes.includes(holderColor + "@7"));
});

// ---- autopilot-ui
async function loadApUi(list, opts) {
    opts = opts || {};
    const src = fs.readFileSync(path.join(__dirname, "..", "public", "autopilot-ui.js"), "utf8");
    const sent = [], hints = [];
    const win = { RailAutopilot: AP, RailDispatch: D, localStorage: { getItem: () => "20", setItem() {} }, confirm: () => true };
    const doc = fakeDom();
    doc.body.contains = () => true;
    const fetchStub = () => Promise.resolve({ ok: true, json: () => Promise.resolve({ local: true }) });
    new Function("window", "document", "fetch", "setInterval", "localStorage", src)(win, doc, fetchStub, () => 0, win.localStorage);
    const t = frames();
    const world = { t: 100, host: true, features: { autopilot: true, engines: true, dispatch: opts.noDispatch ? undefined : true }, autopilots: list, autopilot: list[0] };
    const ui = win.RailAutopilotUI.create({
        getWorld: () => world, frameById: t.frameById, frameTitle: (f) => "Loco " + f.id, consistOf: t.consistOf, canCommand: () => true,
        features: () => world.features, setHint: (m) => hints.push(m),
        sendCommand: (cmd, args) => { sent.push({ cmd, args }); return Promise.resolve({}); },
        routeForTrain: opts.routeForTrain || null,
    });
    await new Promise((r) => setImmediate(r));
    await new Promise((r) => setImmediate(r));
    return { ui, doc, sent, hints, world, t };
}

test("autopilot-ui: badge says who the train holds short for; route pill notes holding", async () => {
    const h = await loadApUi([{ active: true, id: "1A", mode: "auto_stop", target_ms: 6.7, phase: "holding", holding_for: "2A", has_route: true }]);
    const p = h.doc.createElement("div");
    h.ui.addEnginePanel(p, { id: "1A", loco: true });
    const b = all(p, (n) => /ap-badge/.test(n.className))[0];
    assert.match(b.textContent, /Holding short for Loco 2A/);
    assert.match(b.className, /hold/);
    assert.match(h.ui.routeStatus({ trainId: "1A" }), /auto-stop 15 mph · holding/);
    const st = AP.statusFor({ active: true, id: "1A", mode: "cruise", phase: "holding", hold_reason: "holding short of switch 2: occupied" }, null, 0);
    assert.match(st.text, /Holding short of switch 2: occupied/);
    assert.strictEqual(st.cls, "hold");
});

test("autopilot-ui: auto-stop with misaligned switches: info instead of the blocking warning; payload lines as it approaches", async () => {
    const h = await loadApUi([]);
    const cars = h.t.consistOf(h.t.frameById("1A")).cars;
    const rt = routeOf(cars, { x: 25000, y: 2700 }, 0);
    const panel = h.doc.createElement("div");
    h.ui.routeExtras(panel, { route: rt, trainInfo: { consist: { cars: cars, lead: cars[0] } } });
    assert.strictEqual(all(panel, (n) => /ap-warn/.test(n.className)).length, 0);
    assert.match(all(panel, (n) => /ap-info/.test(n.className))[0].textContent, /lines each one as the train approaches/);
    const b = byId(panel, "route-autostop");
    assert.strictEqual(b.disabled, false);
    b.listeners.click();
    assert.strictEqual(h.sent.length, 1);
    assert.strictEqual(h.sent[0].args.mode, "auto_stop");
    assert.strictEqual(h.sent[0].args.line_ahead, true);
    assert.deepStrictEqual(h.sent[0].args.switches[0].slice(0, 2), ["5E", 1]);
    // option turned off on this route: back to the old blocking warning
    rt.lineAhead = false;
    const p2 = h.doc.createElement("div");
    h.ui.routeExtras(p2, { route: rt, trainInfo: { consist: { cars: cars, lead: cars[0] } } });
    assert.strictEqual(all(p2, (n) => /ap-warn/.test(n.className)).length, 1);
    assert.strictEqual(byId(p2, "route-autostop").disabled, true);
    // older RRWorld: the warning blocks like before
    const o = await loadApUi([], { noDispatch: true });
    const p3 = o.doc.createElement("div");
    rt.lineAhead = true;
    o.ui.routeExtras(p3, { route: rt, trainInfo: { consist: { cars: cars, lead: cars[0] } } });
    assert.strictEqual(byId(p3, "route-autostop").disabled, true);
});

test("autopilot-ui: cruise from the loco panel sends the train's route when one is shown", async () => {
    let rt = null;
    const h = await loadApUi([], { routeForTrain: () => rt });
    const cars = h.t.consistOf(h.t.frameById("1A")).cars;
    const p = h.doc.createElement("div");
    h.ui.addEnginePanel(p, { id: "1A", loco: true });
    btn(p, /^Engage cruise$/).listeners.click();
    assert.deepStrictEqual(Object.keys(h.sent[0].args).sort(), ["action", "id", "mode", "target_ms"], "no route: plain cruise");
    rt = routeOf(cars, { x: 25000, y: 2700 }, 0);
    btn(p, /^Engage cruise$/).listeners.click();
    assert.strictEqual(h.sent[1].args.mode, "cruise");
    assert.strictEqual(h.sent[1].args.switches.length, 1);
    assert.strictEqual(h.sent[1].args.line_ahead, true);
    // a backing route is sent with cruise too (the payload is built from the backing end)
    const backCars = h.t.consistOf(h.t.frameById("1A")).cars;
    const gBack = R.buildGraph(yard());
    const backRes = R.routeFrom(gBack, { x: backCars[0].x, y: backCars[0].y, hx: 1, hy: 0 }, { x: 500, y: 0 }, { allowReverse: true, trainCm: 1200 });
    rt = { flip: false, dest: { x: 500, y: 0 }, result: backRes, profile: R.gradeProfile(gBack, backRes, {}),
        plan: R.switchPlan(backRes, () => 0, (id) => id), lineAhead: true };
    btn(p, /^Engage cruise$/).listeners.click();
    assert.ok(h.sent[2].args.points && h.sent[2].args.points.length >= 2, "backing cruise carries the route");
    assert.strictEqual(h.sent[2].args.head_car, backCars[backCars.length - 1].id);
});

test("index.html loads dispatch.js after autopilot.js and before autopilot-ui.js; map.js passes routeForTrain", () => {
    const html = fs.readFileSync(path.join(__dirname, "..", "public", "index.html"), "utf8");
    const i1 = html.indexOf('src="/autopilot.js"'), i2 = html.indexOf('src="/dispatch.js"'), i3 = html.indexOf('src="/autopilot-ui.js"');
    assert.ok(i1 >= 0 && i2 > i1 && i3 > i2);
    const map = fs.readFileSync(path.join(__dirname, "..", "public", "map.js"), "utf8");
    assert.match(map, /routeForTrain: function \(id\) \{ return routeUI && routeUI\.routeForTrain/);
});
