// XZX-48 slow down for sharp curves, map side: node --test RRMap/tests/curve.test.js
// curve.js (radius from the track heading over a 20 m window; joints ignored), synthetic arcs, joint mismatches,
// the real world_tracks.json when present (RAILLINK_WORLD_TRACKS=path or %APPDATA%\RailLink\world_tracks.json),
// the engage / curve_ahead payloads, the bridge validation, the badge text and the Settings curve checkbox.
"use strict";
const test = require("node:test");
const assert = require("node:assert");
const fs = require("fs");
const os = require("os");
const path = require("path");
const R = require("../public/route.js");
const C = require("../public/curve.js");
const AP = require("../public/autopilot.js");
const D = require("../public/dispatch.js");
const makeBridge = require("../bridge.js");

const MPH = 2.2369363;
// ---- synthetic track: pieces { id, start, end, tangents }, linked end1 -> start1 in order
function chain(pieces) {
    return { tracks: pieces.map((p, i) => ({
        id: p.id, type: "Track", "class": "BP_SplineTrack_914_Track", switch: false,
        start: { x: p.a.x, y: p.a.y, z: 0 }, end: { x: p.b.x, y: p.b.y, z: 0 },
        start_tangent: { x: p.ta.x, y: p.ta.y, z: 0 }, end_tangent: { x: p.tb.x, y: p.tb.y, z: 0 },
        connections: { start1: i > 0 ? pieces[i - 1].id : null, end1: i + 1 < pieces.length ? pieces[i + 1].id : null, end2: null, end3: null }
    })) };
}
let nid = 0x100;
function hid() { return (nid++).toString(16).toUpperCase(); }
// straight from p heading h (rad) for len cm in pieces of seg cm; returns { pieces, end, h }
function straight(p, h, len, seg, opts) {
    const out = [];
    const n = Math.max(1, Math.round(len / (seg || 2000)));
    const L = len / n, ux = Math.cos(h), uy = Math.sin(h);
    let cur = { x: p.x, y: p.y };
    for (let i = 0; i < n; i++) {
        // opts.jog: lateral offset (cm) alternating per piece (the snapshot's joint mismatch); opts.kinkDeg: heading noise
        const off = opts && opts.jog ? (i % 2 ? opts.jog : 0) : 0;
        const kh = opts && opts.kinkDeg ? (i % 2 ? 1 : -1) * opts.kinkDeg * Math.PI / 180 : 0;
        const a = { x: cur.x - uy * off, y: cur.y + ux * off };
        const b = { x: cur.x + ux * L - uy * off, y: cur.y + uy * L + ux * off };
        const t = { x: Math.cos(h + kh) * L, y: Math.sin(h + kh) * L };
        out.push({ id: hid(), a: a, b: b, ta: t, tb: t });
        cur = { x: cur.x + ux * L, y: cur.y + uy * L };
    }
    return { pieces: out, end: cur, h: h };
}
// circular arc from p heading h, radius r (cm), turning dir (+1 left) through deg, pieces of stepDeg
function arc(p, h, r, deg, dir, stepDeg) {
    const out = [];
    const n = Math.max(1, Math.round(deg / (stepDeg || 15)));
    const th = (deg / n) * Math.PI / 180;
    const m = 4 * r * Math.tan(th / 4);
    const cx = p.x - Math.sin(h) * r * dir, cy = p.y + Math.cos(h) * r * dir;
    let ang = h - dir * Math.PI / 2, cur = { x: p.x, y: p.y }, hh = h;
    for (let i = 0; i < n; i++) {
        ang += dir * th;
        const nx = cx + Math.cos(ang) * r, ny = cy + Math.sin(ang) * r;
        const h1 = hh + dir * th;
        out.push({ id: hid(), a: cur, b: { x: nx, y: ny }, ta: { x: Math.cos(hh) * m, y: Math.sin(hh) * m }, tb: { x: Math.cos(h1) * m, y: Math.sin(h1) * m } });
        cur = { x: nx, y: ny }; hh = h1;
    }
    return { pieces: out, end: cur, h: hh };
}
// whole-line route over a chain doc from its first piece to its last
function routeAll(doc) {
    const g = R.buildGraph(doc);
    const t = doc.tracks, first = t[0], last = t[t.length - 1];
    const hx = first.end.x - first.start.x, hy = first.end.y - first.start.y;
    const res = R.routeFrom(g, { x: first.start.x + hx * 0.01, y: first.start.y + hy * 0.01, hx: hx, hy: hy }, { x: last.end.x, y: last.end.y }, { allowReverse: false });
    assert.ok(!res.error, res.error);
    return { g: g, res: res };
}
function layout(parts) {
    let p = { x: 0, y: 0 }, h = 0, pieces = [];
    parts.forEach((f) => { const r = f(p, h); pieces = pieces.concat(r.pieces); p = r.end; h = r.h; });
    return chain(pieces);
}

test("synthetic arcs: radius found within 5% (50 / 100 / 200 m), the curve's own stretch, speeds", () => {
    for (const rm of [50, 100, 200]) {
        const doc = layout([(p, h) => straight(p, h, 40000), (p, h) => arc(p, h, rm * 100, 90, 1, 15), (p, h) => straight(p, h, 40000)]);
        const { g, res } = routeAll(doc);
        const prof = C.profile(g, res);
        const sh = C.sharp(prof);
        assert.ok(sh.length >= 1, "found the " + rm + " m curve");
        assert.ok(Math.abs(prof.rMin / 100 - rm) / rm < 0.05, rm + " m: got " + (prof.rMin / 100).toFixed(1));
        const a = Math.min.apply(null, sh.map((s) => s.a)), b = Math.max.apply(null, sh.map((s) => s.b));
        const arcLen = rm * 100 * Math.PI / 2;
        // starts / ends within the 10 m half window (+ a sample) of the true curve
        assert.ok(Math.abs(a - 40000) <= 1600 && Math.abs(b - (40000 + arcLen)) <= 1600, rm + " m: " + a.toFixed(0) + ".." + b.toFixed(0) + " vs 40000.." + (40000 + arcLen).toFixed(0));
        assert.strictEqual(C.limitMph(prof.rMin), Math.round(Math.sqrt(prof.rMin / 100) * MPH));
    }
    assert.deepStrictEqual([300, 200, 100, 50, 30, 20, 3].map((m) => C.limitMph(m * 100)), [null, 32, 22, 16, 12, 10, 5]);
});

test("straight track with 3.8 m joint mismatches (and tiny tangent noise): no curve, unlike a positional circumradius", () => {
    const doc = layout([(p, h) => straight(p, h, 100000, 1500, { jog: 380 })]);
    const { g, res } = routeAll(doc);
    const prof = C.profile(g, res);
    assert.strictEqual(prof.segments.length, 0, "no curve rows: " + JSON.stringify(prof.segments.slice(0, 3)));
    // what a circumradius through positions 10 m apart would say at the jogs (the reason for headings)
    const pts = R.gradeProfile(g, res, {}).points;
    let minCirc = Infinity;
    for (let i = 2; i + 2 < pts.length; i++) {
        const A = pts[i - 2], B = pts[i], Cc = pts[i + 2];
        const a = Math.hypot(B.x - Cc.x, B.y - Cc.y), b = Math.hypot(A.x - Cc.x, A.y - Cc.y), c = Math.hypot(A.x - B.x, A.y - B.y);
        const area2 = Math.abs((B.x - A.x) * (Cc.y - A.y) - (B.y - A.y) * (Cc.x - A.x));
        if (area2 > 1e-6) minCirc = Math.min(minCirc, a * b * c / (2 * area2));
    }
    assert.ok(minCirc < 30000, "a positional circumradius would limit a straight (" + (minCirc / 100).toFixed(0) + " m)");
    const doc2 = layout([(p, h) => straight(p, h, 100000, 1500, { kinkDeg: 0.5 })]);
    const r2 = routeAll(doc2);
    assert.strictEqual(C.sharp(C.profile(r2.g, r2.res)).length, 0, "0.5 degree tangent noise at joints: nothing");
});

test("gentle curves are not limited; an S-bend gets both halves; summary text is imperial", () => {
    const doc = layout([(p, h) => straight(p, h, 20000), (p, h) => arc(p, h, 40000, 30, 1, 10), (p, h) => straight(p, h, 20000)]);
    const r1 = routeAll(doc);
    const p1 = C.profile(r1.g, r1.res);
    assert.strictEqual(C.sharp(p1).length, 0);
    assert.strictEqual(C.summary(p1), "");
    assert.ok(p1.segments.length >= 1 && p1.segments.every((s) => s.r > 30000), "sent for RRWorld's own radius max, but over 300 m");
    const doc2 = layout([(p, h) => straight(p, h, 20000), (p, h) => arc(p, h, 6000, 60, 1, 15), (p, h) => straight(p, h, 3000),
        (p, h) => arc(p, h, 9000, 60, -1, 15), (p, h) => straight(p, h, 20000)]);
    const r2 = routeAll(doc2);
    const p2 = C.profile(r2.g, r2.res);
    const sh = C.sharp(p2);
    assert.ok(sh.some((s) => Math.abs(s.r - 6000) < 400) && sh.some((s) => Math.abs(s.r - 9000) < 500), sh.map((s) => Math.round(s.r / 100)).join(","));
    assert.match(C.summary(p2), /^\d+ sharp curves? \(tightest 19\d ft radius: 17 mph\)$/);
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
test("real world_tracks.json: joints add no heading, every limited stretch is a real curve, fast", { skip: haveSnap ? false : "no world_tracks.json snapshot" }, () => {
    const doc = JSON.parse(fs.readFileSync(snap, "utf8"));
    const g = R.buildGraph(doc);
    function kAt(geo, t) {
        const e = 1e-4, t0 = Math.max(e, Math.min(1 - e, t));
        const a = R.curveAt(geo.g, t0 - e), b = R.curveAt(geo.g, t0), c = R.curveAt(geo.g, t0 + e);
        const dx = (c.x - a.x) / (2 * e), dy = (c.y - a.y) / (2 * e), ddx = (c.x - 2 * b.x + a.x) / (e * e), ddy = (c.y - 2 * b.y + a.y) / (e * e);
        const v = Math.hypot(dx, dy);
        return v < 1e-6 ? 0 : Math.abs(dx * ddy - dy * ddx) / (v * v * v);
    }
    let routes = 0, joints = 0, worstJoint = 0, limited = 0, falseLim = [], km = 0, ms = 0, posJump = 0;
    for (let i = 0; i < 300; i++) {
        const a = g.splines[(i * 7919) % g.splines.length].t, b = g.splines[(i * 104729 + 13) % g.splines.length].t;
        const ang = (i * 37) % 360 * Math.PI / 180;
        const res = R.routeFrom(g, { x: a.x, y: a.y, hx: Math.cos(ang), hy: Math.sin(ang) }, { x: b.x, y: b.y }, { allowReverse: false });
        if (res.error) continue;
        routes++;
        for (let k = 1; k < res.segments.length; k++) {
            const A = res.segments[k - 1], B = res.segments[k];
            if (A.length < 1 || B.length < 1) continue;
            const h1 = C.headingAt(g.geoms[A.geom], A.tb, A.tb >= A.ta), h2 = C.headingAt(g.geoms[B.geom], B.ta, B.tb >= B.ta);
            joints++;
            worstJoint = Math.max(worstJoint, Math.abs(C.wrap(h2 - h1)) * 180 / Math.PI);
            const pa = R.curveAt(g.geoms[A.geom].g, A.tb), pb = R.curveAt(g.geoms[B.geom].g, B.ta);
            posJump = Math.max(posJump, Math.hypot(pa.x - pb.x, pa.y - pb.y));
        }
        const t0 = process.hrtime.bigint();
        const prof = C.profile(g, res);
        ms += Number(process.hrtime.bigint() - t0) / 1e6;
        km += prof.length / 1e5;
        // analytic curvature at every sample (the same t schedule as the profile)
        const ks = [];
        res.segments.forEach((s, si) => {
            const n = Math.max(1, Math.ceil(s.length / 500));
            for (let ii = 0; ii <= n; ii++) {
                if (ii === 0 && ks.length) continue;
                ks.push(s.length < 1 ? 0 : kAt(g.geoms[s.geom], s.ta + (s.tb - s.ta) * ii / n));
            }
        });
        C.sharp(prof).forEach((s) => {
            limited++;
            let kmax = 0;
            prof.samples.forEach((q, j) => { if (q.d >= s.a - 2000 && q.d <= s.b + 2000 && ks[j] > kmax) kmax = ks[j]; });
            const rA = kmax > 0 ? 1 / kmax : Infinity;
            if (rA > 1.5 * s.r) falseLim.push([Math.round(s.r / 100), Math.round(rA / 100), i]);
        });
    }
    console.log("  real snapshot: " + routes + " routes, " + km.toFixed(0) + " km, " + joints + " joints (worst tangent mismatch " + worstJoint.toFixed(3) +
        " deg, worst position mismatch " + (posJump / 100).toFixed(1) + " m), " + limited + " limited stretches, profile " + (ms / km).toFixed(2) + " ms/km");
    assert.ok(routes > 150);
    assert.ok(worstJoint < 1, "joint tangents agree (" + worstJoint.toFixed(3) + " deg)");
    assert.ok(limited > 100, "the map has sharp curves");
    assert.deepStrictEqual(falseLim, [], "every limited stretch has real curvature within 20 m");
    assert.ok(ms / km < 20, (ms / km).toFixed(2) + " ms per km");
});

// ---- payloads ----
function trainOn(doc, x0) {
    const cars = [{ id: "1A", loco: true, x: x0, y: 0, z: 0, mass_kg: 60000 }, { id: "1B", x: x0 - 1500, y: 0, z: 0, mass_kg: 20000 }, { id: "1C", x: x0 - 3000, y: 0, z: 0, mass_kg: 20000 }];
    return cars;
}
function curvyRoute() {
    const doc = layout([(p, h) => straight(p, h, 60000), (p, h) => arc(p, h, 5000, 90, 1, 15), (p, h) => straight(p, h, 30000)]);
    const g = R.buildGraph(doc);
    const cars = trainOn(doc, 20000);
    const last = doc.tracks[doc.tracks.length - 1];
    const res = R.routeFrom(g, { x: cars[0].x, y: 0, hx: 1, hy: 0 }, { x: last.end.x, y: last.end.y - 1000 }, { allowReverse: false });
    assert.ok(!res.error, res.error);
    const route = { flip: false, dest: { x: last.end.x, y: last.end.y }, result: res, profile: R.gradeProfile(g, res, {}),
        plan: R.switchPlan(res, () => 0, (id) => id), curve: C.profile(g, res) };
    return { doc, g, cars, route };
}
function withBridge(fn) {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), "rr-ap48-"));
    try { return fn(makeBridge(dir)); } finally { fs.rmSync(dir, { recursive: true, force: true }); }
}

test("engage payloads: the route's curves along the sent polyline (dispatch and plain), curve_slowdown, watch leaves them out", () => {
    const { cars, route } = curvyRoute();
    const b = D.buildRoute({ route: route, cars: cars, loco: cars[0] });
    assert.ok(!b.error, b.error);
    assert.ok(Array.isArray(b.args.curve) && b.args.curve.length >= 1);
    // the arc starts 400 m ahead of the loco (60000 - 20000) in polyline cm (the loco is at 0)
    const sharp = b.args.curve.filter((r) => r[2] < 30000);
    const a = Math.min.apply(null, sharp.map((r) => r[0])), z = Math.max.apply(null, sharp.map((r) => r[1]));
    assert.ok(Math.abs(a - 40000) < 1700 && Math.abs(z - (40000 + 5000 * Math.PI / 2)) < 1700, a + ".." + z);
    // the window ramps in / out over 10 m each side (gentler rows), the curve itself at its radius
    assert.ok(sharp.every((r) => r[2] >= 4700) && Math.abs(Math.min.apply(null, sharp.map((r) => r[2])) - 5000) < 250, JSON.stringify(sharp));
    assert.strictEqual(D.buildRoute({ route: route, cars: cars, loco: cars[0], curve: false }).args.curve, undefined);
    const as = AP.buildAutoStop({ route: route, cars: cars, loco: cars[0], targetMs: 10, dispatch: true, curveSlowdown: false });
    assert.ok(!as.error, as.error);
    assert.deepStrictEqual(as.args.curve, b.args.curve);
    assert.strictEqual(as.args.curve_slowdown, false);
    // without dispatch.js features: still sent, mapped by scale, with head / train length for the train's extent
    const plain = AP.buildAutoStop({ route: route, cars: cars, loco: cars[0], targetMs: 10 });
    assert.ok(!plain.error, plain.error);
    const ps = plain.args.curve.filter((r) => r[2] < 30000);
    assert.ok(Math.abs(Math.min.apply(null, ps.map((r) => r[0])) - a) < 300, "plain mapping close to the dispatch one");
    assert.strictEqual(plain.args.head_cm, 0);
    assert.strictEqual(plain.args.train_cm, 3000);
    assert.strictEqual(AP.buildAutoStop({ route: route, cars: cars, loco: cars[0], targetMs: 10, curve: false }).args.curve, undefined);
    const cr = AP.buildCruise("1A", 10, undefined, { route: route, cars: cars, loco: cars[0] }, { curveSlowdown: true });
    assert.ok(cr.route && cr.args.curve.length && cr.args.curve_slowdown === true);
    assert.strictEqual(AP.buildCruise("1A", 10, undefined, { route: route, cars: cars, loco: cars[0], curve: false }).args.curve, undefined);
    assert.ok(!("curve_slowdown" in AP.buildCruise("1A", 10).args));
    const w = D.buildWatch({ route: route, cars: cars });
    assert.ok(!w.error && !("curve" in w.args), "watched routes carry no curves");
    assert.deepStrictEqual(AP.buildCurveSlowdown("1A", true).args, { action: "curve_slowdown", id: "1A", enabled: true });
    assert.match(AP.buildCurveSlowdown("1A", "on").error, /true or false/);
    withBridge((br) => {
        const cmd = br.buildCommand({ cmd: "autopilot", args: as.args });
        assert.deepStrictEqual(cmd.args.curve, as.args.curve);
        assert.strictEqual(cmd.args.curve_slowdown, false);
        assert.ok(JSON.stringify(cmd).length < 16384);
    });
});

test("cruise with no route: curve_ahead covers the track both ways around the loco, the train's extent, a sig", () => {
    const { doc, g, cars } = curvyRoute();
    const b = AP.buildCurveAhead("1A", { graph: g, stateOf: () => 0, loco: cars[0], cars: cars });
    assert.ok(!b.error, b.error);
    const a = b.args;
    assert.strictEqual(a.action, "curve_ahead");
    assert.ok(a.points.length >= 2 && a.points.length <= 300);
    // the polyline starts at the line's west end (the loco is 200 m in), the loco 200 m along it
    assert.ok(Math.abs(a.points[0][0]) < 50 && Math.abs(a.points[0][1]) < 50, JSON.stringify(a.points[0]));
    const sharp = a.curve.filter((r) => r[2] < 30000);
    assert.ok(sharp.length >= 1);
    assert.ok(Math.abs(Math.min.apply(null, sharp.map((r) => r[0])) - 60000) < 1700, "the arc at 600 m along: " + JSON.stringify(sharp));
    // extent: loco at the front, 30 m of train behind, plus half a car each way
    assert.ok(Math.abs(a.ext[0] + 3700) < 100 && Math.abs(a.ext[1] - 700) < 100, JSON.stringify(a.ext));
    assert.match(a.sig, /^[0-9a-z]+-[0-9a-z]+$/);
    assert.ok(Array.isArray(b.switches));
    assert.match(AP.buildCurveAhead("1A", { graph: g, stateOf: () => 0, loco: { x: 0, y: 900000 }, cars: [] }).error, /not on known track/);
    withBridge((br) => {
        const cmd = br.buildCommand({ cmd: "autopilot", args: a }).args;
        assert.strictEqual(cmd.action, "curve_ahead");
        assert.strictEqual(cmd.id, "1A");
        assert.deepStrictEqual(cmd.ext, a.ext);
        assert.deepStrictEqual(cmd.curve, a.curve);
        assert.strictEqual(cmd.sig, a.sig);
    });
});

test("bridge: curve rows, curve_slowdown, curve_ahead and the malformed ones", () => {
    withBridge((b) => {
        const cmd = (args) => b.buildCommand({ cmd: "autopilot", args: args }).args;
        const pts = [[0, 0, 0], [1000, 0, 0]];
        const eng = { action: "engage", id: "ab12", mode: "auto_stop", target_ms: 5, points: pts, stop_cm: 900 };
        assert.deepStrictEqual(cmd(Object.assign({}, eng, { curve: [[10.4, 20, 5000]], curve_slowdown: true })).curve, [[10, 20, 5000]]);
        assert.strictEqual(cmd(Object.assign({}, eng, { curve_slowdown: false })).curve_slowdown, false);
        assert.throws(() => cmd(Object.assign({}, eng, { curve_slowdown: "no" })), /curve_slowdown/);
        assert.throws(() => cmd(Object.assign({}, eng, { curve: [[20, 10, 5000]] })), /curve row/);
        assert.throws(() => cmd(Object.assign({}, eng, { curve: [[10, 20, 0]] })), /curve row/);
        assert.throws(() => cmd(Object.assign({}, eng, { curve: [[10, 20]] })), /curve row/);
        assert.throws(() => cmd(Object.assign({}, eng, { curve: [[10, "x", 50]] })), /curve row/);
        assert.throws(() => cmd(Object.assign({}, eng, { curve: "x" })), /curve rows/);
        const many = []; for (let i = 0; i < 401; i++) many.push([i, i + 1, 100]);
        assert.throws(() => cmd(Object.assign({}, eng, { curve: many })), /curve rows/);
        const cruise = cmd({ action: "engage", id: "ab12", mode: "cruise", target_ms: 5, curve: [[1, 2, 3]], curve_slowdown: true });
        assert.ok(!("curve" in cruise) && cruise.curve_slowdown === true, "rows only ride with a route");
        assert.deepStrictEqual(cmd({ action: "curve_slowdown", id: "ab12", enabled: false }), { action: "curve_slowdown", id: "AB12", enabled: false });
        assert.throws(() => cmd({ action: "curve_slowdown", id: "ab12", enabled: 1 }), /enabled/);
        const ca = { action: "curve_ahead", id: "ab12", points: pts, curve: [[0, 10, 5000]], ext: [-3000, 700], sig: "abc-def" };
        assert.deepStrictEqual(cmd(ca), { action: "curve_ahead", id: "AB12", points: pts, curve: [[0, 10, 5000]], ext: [-3000, 700], sig: "abc-def" });
        assert.deepStrictEqual(cmd(Object.assign({}, ca, { curve: [] })).curve, []);
        assert.throws(() => cmd(Object.assign({}, ca, { curve: undefined })), /curve rows/);
        assert.throws(() => cmd(Object.assign({}, ca, { ext: [700, -3000] })), /extent/);
        assert.throws(() => cmd(Object.assign({}, ca, { ext: [0] })), /extent/);
        assert.throws(() => cmd(Object.assign({}, ca, { sig: "a b" })), /sig/);
        assert.throws(() => cmd(Object.assign({}, ca, { points: [[0, 0]] })), /route points/);
    });
});

test("badge: 'Curve ahead: slowing to N mph' / 'Curve limit N mph' while a curve holds the train under its target", () => {
    const run = { active: true, id: "L1", mode: "cruise", target_ms: 13.4, phase: "braking", loco_count: 1 };
    assert.strictEqual(AP.statusFor(Object.assign({}, run, { curve_state: "slowing", curve_limit_ms: 7.1 })).text, "Cruise \u00b7 30 mph \u00b7 Curve ahead: slowing to 16 mph");
    const lim = AP.statusFor(Object.assign({}, run, { phase: "cruising", curve_state: "limit", curve_limit_ms: 7.1 }));
    assert.strictEqual(lim.text, "Cruise \u00b7 30 mph \u00b7 Curve limit 16 mph");
    assert.strictEqual(lim.cls, "curve");
    assert.strictEqual(AP.statusFor(run).text, "Cruise \u00b7 30 mph \u00b7 braking");
    // a hold wins over the curve text
    const held = AP.statusFor(Object.assign({}, run, { phase: "holding", hold_reason: "holding short of switch 1", curve_state: "slowing", curve_limit_ms: 7.1 }));
    assert.ok(!/Curve/.test(held.text) && held.cls === "hold", held.text);
    assert.strictEqual(AP.curveLabel(true), "Slow for sharp curves: ON");
    assert.strictEqual(AP.curveText({ active: false, curve_state: "limit", curve_limit_ms: 7 }), "");
});

test("index.html loads curve.js after route.js and before route-ui.js / autopilot-ui.js", () => {
    const html = fs.readFileSync(path.join(__dirname, "..", "public", "index.html"), "utf8");
    const i = html.indexOf("/curve.js");
    assert.ok(i > html.indexOf("/route.js") && i < html.indexOf("/route-ui.js") && i < html.indexOf("/autopilot-ui.js"));
});

// ---- autopilot-ui.js on a fake DOM ----
function fakeDom() {
    const ids = {};
    function node(tag) {
        return { tagName: String(tag).toUpperCase(), children: [], className: "", textContent: "", attrs: {}, listeners: {},
            disabled: false, hidden: false, checked: false, title: "", id: "", type: "",
            appendChild(c) { this.children.push(c); c.parent = this; return c; },
            setAttribute(k, v) { this.attrs[k] = String(v); if (k === "id") { this.id = String(v); ids[this.id] = this; } },
            addEventListener(k, fn) { this.listeners[k] = fn; } };
    }
    function reg(n, id) { n.id = id; ids[id] = n; return n; }
    const hold = reg(node("input"), "ap-hold-pressure");
    hold.type = "checkbox"; hold.checked = true;
    const holdLabel = reg(node("label"), "ap-hold-label");
    holdLabel.className = "color";
    holdLabel.textContent = "Hold pressure (cutoff)";
    holdLabel.appendChild(hold);
    const curve = reg(node("input"), "ap-curve-slowdown");
    curve.type = "checkbox"; curve.checked = true;
    const curveLabel = reg(node("label"), "ap-curve-label");
    curveLabel.className = "color";
    curveLabel.hidden = true;
    curveLabel.textContent = "Slow for sharp curves";
    curveLabel.appendChild(curve);
    const note = reg(node("p"), "ap-settings-note");
    const box = reg(node("div"), "ap-settings");
    box.hidden = true;
    box.appendChild(holdLabel);
    box.appendChild(curveLabel);
    box.appendChild(note);
    const body = node("body");
    body.contains = () => true;
    body.appendChild(box);
    return { createElement: node, body: body, getElementById: (id) => ids[id] || null };
}
function all(n, pred, out) {
    out = out || [];
    if (pred(n)) out.push(n);
    (n.children || []).forEach((c) => all(c, pred, out));
    return out;
}
function flip(input) {
    input.checked = !input.checked;
    input.listeners.change();
}
async function loadUi(me, autopilots, features, opts) {
    opts = opts || {};
    const src = fs.readFileSync(path.join(__dirname, "..", "public", "autopilot-ui.js"), "utf8");
    const sent = [], hints = [], store = opts.store || {};
    const ls = { getItem: (k) => (k in store ? store[k] : null), setItem: (k, v) => { store[k] = String(v); } };
    const win = { RailAutopilot: AP, RailCurve: C, localStorage: ls };
    const doc = fakeDom();
    const fetchStub = () => Promise.resolve({ ok: true, json: () => Promise.resolve(me) });
    const fn = new Function("window", "document", "fetch", "setInterval", "localStorage", src);
    fn(win, doc, fetchStub, () => 0, ls);
    const { g, cars } = curvyRoute();
    const loco = Object.assign({}, cars[0], { id: "L1" });
    const frames = { L1: loco };
    const world = { t: 100, host: true, features: Object.assign({ autopilot: true, engines: true, curve: true }, features || {}), autopilots: autopilots || [] };
    const ui = win.RailAutopilotUI.create({
        getWorld: () => world, canCommand: () => opts.canCommand !== false, features: () => world.features, setHint(m) { hints.push(m); },
        frameById: (id) => frames[id] || null, consistOf: () => ({ cars: [loco, cars[1], cars[2]], lead: loco }),
        trackContext: () => ({ graph: g, stateOf: () => 0 }),
        sendCommand: (cmd, args, o) => { sent.push({ cmd, args, opts: o }); return Promise.resolve({}); },
    });
    await new Promise((r) => setImmediate(r));
    await new Promise((r) => setImmediate(r));
    return { ui, doc, sent, hints, world, store, loco };
}
const RUN = { active: true, id: "L1", mode: "cruise", target_ms: 13.4, phase: "cruising", loco_count: 1, curve_slowdown: true };

test("Settings: 'Slow for sharp curves' checkbox (needs features.curve); engage carries the preference; live toggle", async () => {
    const { ui, doc, sent, hints, store, world } = await loadUi({ local: true }, []);
    const panel = doc.createElement("div");
    ui.addEnginePanel(panel, Object.assign({ id: "L1", loco: true }));
    assert.strictEqual(all(panel, (n) => /sharp curves/.test(n.textContent || "")).length, 0, "not on the loco panel");
    const sw = doc.getElementById("ap-curve-slowdown");
    const label = doc.getElementById("ap-curve-label");
    assert.strictEqual(doc.getElementById("ap-settings").hidden, false);
    assert.strictEqual(label.hidden, false, "shown when features.curve is on");
    assert.match(label.textContent, /Slow for sharp curves/);
    assert.strictEqual(sw.checked, true);
    assert.match(sw.title, /300 m/);
    const engage = all(panel, (n) => n.tagName === "BUTTON" && n.textContent === "Engage cruise")[0];
    engage.listeners.click();
    assert.strictEqual(sent[0].args.curve_slowdown, true);
    flip(sw);
    assert.strictEqual(store["raillink.autopilot.curve"], "off");
    assert.strictEqual(sent.length, 1, "nothing sent with no train running");
    assert.match(hints[hints.length - 1], /next cruise \/ auto-stop/);
    engage.listeners.click();
    assert.strictEqual(sent[1].args.curve_slowdown, false);
    // running: the checkbox follows world.json and sends curve_slowdown for that train
    world.autopilots = [Object.assign({}, RUN)];
    ui.refresh();
    sent.length = 0;
    assert.strictEqual(sw.checked, true, "follows the running train");
    flip(sw);
    const live = sent.filter((s) => s.args.action === "curve_slowdown");
    assert.deepStrictEqual(live[0].args, { action: "curve_slowdown", id: "L1", enabled: false });
    assert.strictEqual(sw.checked, false);
    // older RRWorld (no features.curve): no control, no field
    const old = await loadUi({ local: true }, [], { curve: false });
    const p2 = old.doc.createElement("div");
    old.ui.addEnginePanel(p2, { id: "L1", loco: true });
    assert.strictEqual(all(p2, (n) => /sharp curves/.test(n.textContent || "")).length, 0);
    assert.strictEqual(old.doc.getElementById("ap-curve-label").hidden, true);
    assert.strictEqual(old.doc.getElementById("ap-settings").hidden, false, "hold pressure still has a section");
    all(p2, (n) => n.tagName === "BUTTON" && n.textContent === "Engage cruise")[0].listeners.click();
    assert.ok(!("curve_slowdown" in old.sent[0].args));
    // view-only: section hidden
    const vo = await loadUi({ local: false, role: "view" }, []);
    const p3 = vo.doc.createElement("div");
    vo.ui.addEnginePanel(p3, { id: "L1", loco: true });
    assert.strictEqual(all(p3, (n) => n.tagName === "BUTTON").length, 0);
    assert.strictEqual(vo.doc.getElementById("ap-settings").hidden, true);
});

test("route panel has no curve switch; auto-stop carries the curves and curve_slowdown", async () => {
    const { ui, doc, sent } = await loadUi({ local: true }, []);
    const { route, cars } = curvyRoute();
    const tcars = [Object.assign({}, cars[0], { id: "L1" }), cars[1], cars[2]];
    const rp = doc.createElement("div");
    ui.routeExtras(rp, { route: route, trainInfo: { consist: { cars: tcars, lead: tcars[0] } } });
    assert.strictEqual(all(rp, (n) => /sharp curves/.test(n.textContent || "")).length, 0);
    assert.strictEqual(doc.getElementById("ap-curve-slowdown").checked, true);
    all(rp, (n) => n.tagName === "BUTTON" && /Auto-stop at destination/.test(n.textContent))[0].listeners.click();
    assert.strictEqual(sent[0].args.mode, "auto_stop");
    assert.strictEqual(sent[0].args.curve_slowdown, true);
    assert.ok(sent[0].args.curve.some((r) => r[2] < 30000));
});

test("Settings applies curve_slowdown to every running train, and a saved off is read back", async () => {
    const two = [
        Object.assign({}, RUN, { id: "L1" }),
        Object.assign({}, RUN, { id: "L2", curve_slowdown: true }),
    ];
    const { doc, sent } = await loadUi({ local: true }, two);
    flip(doc.getElementById("ap-curve-slowdown"));
    const cmds = sent.filter((s) => s.args.action === "curve_slowdown").map((s) => s.args);
    assert.deepStrictEqual(cmds, [
        { action: "curve_slowdown", id: "L1", enabled: false },
        { action: "curve_slowdown", id: "L2", enabled: false },
    ]);
    const store = { "raillink.autopilot.curve": "off" };
    const again = await loadUi({ local: true }, [], {}, { store: store });
    assert.strictEqual(again.doc.getElementById("ap-curve-slowdown").checked, false);
    const blocked = await loadUi({ local: true }, [], {}, { canCommand: false });
    const sw = blocked.doc.getElementById("ap-curve-slowdown");
    assert.strictEqual(sw.disabled, true);
    sw.checked = false;
    sw.listeners.change();
    assert.strictEqual(blocked.sent.length, 0);
    assert.strictEqual(sw.checked, true);
});

test("cruise with no route: the page sends curve_ahead quietly, once, and again after 400 m or when RRWorld drops it", async () => {
    const realNow = Date.now;
    let now = 1e12;
    Date.now = () => now;
    try {
        const { ui, sent, world, loco } = await loadUi({ local: true }, [Object.assign({}, RUN)]);
        ui.refresh();
        let ca = sent.filter((s) => s.args.action === "curve_ahead");
        assert.strictEqual(ca.length, 1, "sent for the running cruise");
        assert.strictEqual(ca[0].opts.quiet, true, "quiet: no ack slot, no hint");
        assert.strictEqual(ca[0].args.id, "L1");
        await new Promise((r) => setImmediate(r));
        // RRWorld took it
        world.autopilots = [Object.assign({}, RUN, { curve_ahead_sig: ca[0].args.sig, curve_src: "ahead" })];
        now += 10000; ui.refresh();
        assert.strictEqual(sent.filter((s) => s.args.action === "curve_ahead").length, 1, "not resent while it holds and the loco is near");
        loco.x += 41000;
        now += 10000; ui.refresh();
        assert.strictEqual(sent.filter((s) => s.args.action === "curve_ahead").length, 2, "resent after 410 m");
        await new Promise((r) => setImmediate(r));
        // RRWorld dropped it (left the profile)
        world.autopilots = [Object.assign({}, RUN)];
        now += 10000; ui.refresh();
        assert.strictEqual(sent.filter((s) => s.args.action === "curve_ahead").length, 3, "resent when RRWorld has none");
        await new Promise((r) => setImmediate(r));
        // not for a train with a route, nor with the curves off, nor for auto-stop
        sent.length = 0;
        for (const e of [{ has_route: true }, { curve_slowdown: false }, { mode: "auto_stop" }]) {
            world.autopilots = [Object.assign({}, RUN, e)];
            now += 10000; ui.refresh();
        }
        assert.strictEqual(sent.filter((s) => s.args.action === "curve_ahead").length, 0);
        // view-only page: nothing
        const vo = await loadUi({ local: false, role: "view" }, [Object.assign({}, RUN)]);
        vo.ui.refresh();
        assert.strictEqual(vo.sent.length, 0);
    } finally {
        Date.now = realNow;
    }
});
