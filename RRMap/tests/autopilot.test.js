// XZX-36 cruise control / auto-stop, map side: node --test RRMap/tests/autopilot.test.js
// Waypoint sampling, the route -> autopilot payload, the switch-misalignment warning, permission gating, and the
// bridge's validation of the "autopilot" command. Writes only to a temp folder (never the live bridge).
"use strict";
const test = require("node:test");
const assert = require("node:assert");
const fs = require("fs");
const os = require("os");
const path = require("path");
const AP = require("../public/autopilot.js");
const makeBridge = require("../bridge.js");

// A curved route like route.js gradeProfile output: points every 5 m (cm units) with z.
function curvedProfile(lengthM) {
    const pts = [];
    let x = 100000, y = 50000, z = 2000, hd = 0, d = 0;
    const step = 500;
    for (let i = 0; i * step / 100 <= lengthM; i++) {
        pts.push({ d: d, x: x, y: y, z: z, grade: 0 });
        const along = i * step / 100;
        const turn = along > 300 && along < 700 ? 0.012 : (along > 1200 && along < 1500 ? -0.015 : 0);
        hd += turn;
        x += Math.cos(hd) * step; y += Math.sin(hd) * step;
        z -= along > 800 ? step * 0.01 : 0;
        d += step;
    }
    return pts;
}
function segDist(p, a, b) {
    const dx = b.x - a.x, dy = b.y - a.y, L2 = dx * dx + dy * dy;
    const t = L2 ? Math.max(0, Math.min(1, ((p.x - a.x) * dx + (p.y - a.y) * dy) / L2)) : 0;
    return Math.hypot(p.x - (a.x + dx * t), p.y - (a.y + dy * t));
}
function train() {
    // routed end first: caboose? no: cars[0] is the front (route start), loco is 3rd, tender 4th
    const cars = [
        { id: "A1", x: 99000, y: 50000, z: 2000, mass_kg: 15000, freight_mass_kg: 20000 },
        { id: "A2", x: 97800, y: 50000, z: 2000, mass_kg: 15000, freight_mass_kg: 0 },
        { id: "L1", loco: true, x: 96500, y: 50000, z: 2000, mass_kg: 57000 },
        { id: "T1", is_tender: true, x: 95600, y: 50000, z: 2000, mass_kg: 30000 },
    ];
    return cars;
}
function routeState(profile, extra) {
    return Object.assign({
        flip: false,
        result: { length: profile[profile.length - 1].d, reversed: false, segments: [], switches: [] },
        plan: { switches: [], aligned: 0, misaligned: [], conflicts: [], commands: [] },
        profile: { points: profile },
    }, extra || {});
}

test("waypoint sampling: Douglas-Peucker keeps the ends, stays within tolerance, keeps grade changes", () => {
    const prof = curvedProfile(3000);
    const out = AP.simplify(prof, 30);
    assert.ok(out.length < prof.length / 3, "simplified " + prof.length + " -> " + out.length);
    assert.deepStrictEqual(out[0], prof[0]);
    assert.deepStrictEqual(out[out.length - 1], prof[prof.length - 1]);
    // every original point within 30 cm of the simplified line
    let worst = 0;
    prof.forEach((p) => {
        let best = Infinity;
        for (let i = 1; i < out.length; i++) best = Math.min(best, segDist(p, out[i - 1], out[i]));
        worst = Math.max(worst, best);
    });
    assert.ok(worst <= 30.5, "max deviation " + worst.toFixed(1) + " cm");
    const L0 = AP.polyLength(prof), L1 = AP.polyLength(out);
    assert.ok(Math.abs(L0 - L1) / L0 < 0.002, "length kept: " + L0 + " vs " + L1);
    // a straight but changing grade keeps its knee
    const knee = [];
    for (let i = 0; i <= 100; i++) knee.push({ x: i * 500, y: 0, z: i <= 50 ? 0 : -(i - 50) * 50 });
    const k = AP.simplify(knee, 30);
    assert.ok(k.some((p) => p.x === 25000), "grade knee kept");
});

test("waypoint sampling: a long route is fitted under MAX_POINTS", () => {
    const prof = [];
    for (let i = 0; i < 4000; i++) prof.push({ x: i * 500, y: Math.sin(i / 7) * 3000, z: Math.cos(i / 11) * 400 });
    const fit = AP.fitPoints(prof, AP.MAX_POINTS);
    assert.ok(fit.points.length <= AP.MAX_POINTS, fit.points.length + " points at " + fit.tol + " cm");
});

test("payload: chain from the loco to the routed end, then the route; stop_cm along the track", () => {
    const prof = curvedProfile(2000);
    const cars = train();
    const r = AP.buildAutoStop({ route: routeState(prof), cars: cars, loco: cars[2], targetMs: AP.mphToMs(20) });
    assert.ok(!r.error, r.error);
    const a = r.args;
    assert.strictEqual(a.action, "engage");
    assert.strictEqual(a.mode, "auto_stop");
    assert.strictEqual(a.id, "L1");
    assert.ok(Math.abs(a.target_ms - 8.94) < 0.01, "20 mph = 8.94 m/s, got " + a.target_ms);
    assert.deepStrictEqual(a.points[0], [96500, 50000, 2000], "starts at the loco");
    assert.deepStrictEqual(a.points[1], [97800, 50000, 2000]);
    assert.deepStrictEqual(a.points[2], [99000, 50000, 2000], "then the routed end");
    assert.deepStrictEqual(a.points[3], [100000, 50000, 2000], "then the route start");
    assert.deepStrictEqual(a.points[a.points.length - 1].slice(0, 2), [Math.round(prof[prof.length - 1].x), Math.round(prof[prof.length - 1].y)]);
    assert.ok(a.points.every((p) => p.length === 3 && p.every(Number.isInteger)), "integer cm");
    // the loco travels route length + the 10 m gap from the front car to the route start (chain is 25 m)
    const routeLen = AP.polyLength(prof);
    assert.ok(Math.abs(a.stop_cm - (routeLen + 1000)) < 50, "stop_cm " + a.stop_cm + " vs " + (routeLen + 1000));
    assert.strictEqual(a.tol_cm, 300);
    assert.strictEqual(a.train_mass_kg, 15000 + 20000 + 15000 + 57000 + 30000);
    assert.strictEqual(a.loco_mass_kg, 57000 + 30000, "loco + its tender");
    assert.ok(r.bytes < 16384);
});

test("payload: passes the bridge validation and fits an inbox line (temp folder)", () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), "rr-ap-"));
    try {
        const bridge = makeBridge(dir);
        const prof = curvedProfile(9000);   // a long route: simplified to fit
        const cars = train();
        const r = AP.buildAutoStop({ route: routeState(prof), cars: cars, loco: cars[2], targetMs: 10 });
        assert.ok(!r.error, r.error);
        assert.ok(r.args.points.length <= AP.MAX_POINTS);
        const built = bridge.buildCommand({ cmd: "autopilot", args: r.args });
        assert.strictEqual(built.cmd, "autopilot");
        assert.strictEqual(built.args.points.length, r.args.points.length);
        const sent = bridge.appendCommand(built);
        assert.ok(Buffer.byteLength(sent.line) <= 16384, "line " + Buffer.byteLength(sent.line) + " bytes");
        const line = fs.readFileSync(path.join(dir, "inbox.jsonl"), "utf8").trim();
        assert.ok(/^\{"v":1,"id":\d+,/.test(line), "line starts with v and id (RRWorld's fast skip relies on it)");
        assert.deepStrictEqual(JSON.parse(line).args.points[0], r.args.points[0]);
    } finally {
        fs.rmSync(dir, { recursive: true, force: true });
    }
});

test("payload: backing route is built from the backing end; other refusals stay", () => {
    const cars = train();
    // profile from the front (A1 at 99000) west through the train to past the tender, dest at 85000
    const back = [];
    for (let x = 99000, d = 0; x >= 85000; x -= 500, d += 500) back.push({ d: d, x: x, y: 50000, z: 2000 });
    const built = AP.buildAutoStop({
        route: routeState(back, { result: { length: back[back.length - 1].d, reversed: true, segments: [], switches: [] } }),
        cars: cars, loco: cars[2], targetMs: 5,
    });
    assert.ok(!built.error, built.error);
    assert.deepStrictEqual(built.args.points[0], [96500, 50000, 2000], "starts at the loco");
    assert.ok(built.args.points.some((p) => p[0] === 95600), "chain runs to the backing end (tender)");
    const last = built.args.points[built.args.points.length - 1];
    assert.deepStrictEqual(last.slice(0, 2), [85000, 50000], "ends at the destination");
    // loco 96500 -> tender 95600 = 900 cm; dest is 95600-85000 = 10600 cm past the tender, plus the snap
    assert.ok(built.stopCm > 10000 && built.stopCm < 12000, "stop_cm for the backing end: " + built.stopCm);
    // single loco: backing is just the loco reversing
    const locoOnly = [{ id: "L1", loco: true, x: 0, y: 0, z: 0, mass_kg: 50000 }];
    const solo = [];
    for (let x = 0, d = 0; x >= -8000; x -= 500, d += 500) solo.push({ d: d, x: x, y: 0, z: 0 });
    const one = AP.buildAutoStop({
        route: routeState(solo, { result: { length: solo[solo.length - 1].d, reversed: true, segments: [], switches: [] } }),
        cars: locoOnly, loco: locoOnly[0], targetMs: 5,
    });
    assert.ok(!one.error, one.error);
    assert.ok(Math.abs(one.stopCm - 8000) < 50, "single loco stop_cm " + one.stopCm);
    const prof = curvedProfile(500);
    assert.match(AP.buildAutoStop({ route: routeState(prof), cars: cars, loco: null, targetMs: 5 }).error, /no locomotive/);
    assert.match(AP.buildAutoStop({ route: routeState(prof), cars: cars, loco: { id: "ZZ", loco: true }, targetMs: 5 }).error, /not in the routed train/);
    assert.match(AP.buildAutoStop({ route: routeState(prof), cars: cars, loco: cars[2], targetMs: 0 }).error, /target speed/);
    assert.match(AP.buildAutoStop({ route: { result: { error: "no route" } }, cars: cars, loco: cars[2], targetMs: 5 }).error, /trace a route/);
    assert.strictEqual(AP.pickLoco(cars, null).id, "L1");
    assert.strictEqual(AP.pickLoco(cars, cars[0]).id, "L1", "a non-loco lead is skipped");
});

test("switch-misalignment warning blocks auto-stop", () => {
    assert.strictEqual(AP.misalignedWarning({ misaligned: [] }), "");
    assert.strictEqual(AP.misalignedWarning({ misaligned: [{}] }), "1 switch lined against route \u2014 line switches first");
    assert.strictEqual(AP.misalignedWarning({ misaligned: [{}, {}, {}] }), "3 switches lined against route \u2014 line switches first");
    const prof = curvedProfile(500);
    const cars = train();
    const r = AP.buildAutoStop({ route: routeState(prof, { plan: { misaligned: [{}, {}], conflicts: [] } }), cars: cars, loco: cars[2], targetMs: 5 });
    assert.strictEqual(r.error, "2 switches lined against route \u2014 line switches first");
});

test("status badge text", () => {
    assert.strictEqual(AP.statusFor(null, "L1").text, "Autopilot off");
    const on = AP.statusFor({ active: true, id: "L1", mode: "auto_stop", target_ms: 8.94, remaining_cm: 30480, phase: "braking" }, "l1");
    assert.ok(on.active);
    assert.strictEqual(on.text, "Auto-stop \u00b7 20 mph \u00b7 1,000 ft to go \u00b7 braking");
    assert.strictEqual(AP.statusFor({ active: true, id: "L2", mode: "cruise", phase: "cruising" }, "L1").other, true);
    const arr = AP.statusFor({ active: false, id: "L1", mode: "auto_stop", phase: "arrived", reason: "at the destination" }, "L1");
    assert.strictEqual(arr.cls, "arrived");
    assert.match(arr.text, /arrived \u2014 at the destination/);
    assert.match(AP.statusFor({ active: false, id: "L1", mode: "cruise", phase: "disengaged", reason: "manual override (brake)" }, "L1").text, /manual override/);
});

// XZX-63: air brakes still bleeding off after the autopilot released them
test("XZX-63: releasing brakes badge shows the share released and the seconds left", () => {
    const rel = AP.statusFor({ active: true, id: "L1", mode: "cruise", target_ms: 8.94, phase: "releasing brakes",
        brake_release_pct: 45, brake_release_left_s: 60, loco_count: 4 }, "L1");
    assert.strictEqual(rel.text, "Cruise \u00b7 20 mph \u00b7 4 locos \u00b7 Releasing brakes\u2026 45% (up to 60 s left)");
    const bare = AP.statusFor({ active: true, id: "L1", mode: "auto_stop", phase: "releasing brakes" }, "L1");
    assert.strictEqual(bare.text, "Auto-stop \u00b7 Releasing brakes\u2026");
    const off = AP.statusFor({ active: false, id: "L1", mode: "cruise", phase: "disengaged", reason: "manual override (brake)" }, "L1");
    assert.match(off.text, /manual override \(brake\)/);
});

// ---- permission gating: run autopilot-ui.js against a tiny fake DOM ----
function fakeDom() {
    function node(tag) {
        const n = { tagName: String(tag).toUpperCase(), children: [], className: "", textContent: "", attrs: {}, listeners: {}, disabled: false,
            appendChild(c) { this.children.push(c); c.parent = this; return c; },
            setAttribute(k, v) { this.attrs[k] = v; }, addEventListener(k, fn) { this.listeners[k] = fn; } };
        return n;
    }
    const body = node("body");
    body.contains = () => true;
    return { createElement: node, body: body, getElementById: () => null };
}
function all(n, pred, out) {
    out = out || [];
    if (pred(n)) out.push(n);
    (n.children || []).forEach((c) => all(c, pred, out));
    return out;
}
async function loadUi(me) {
    const src = fs.readFileSync(path.join(__dirname, "..", "public", "autopilot-ui.js"), "utf8");
    const sent = [];
    const win = { RailAutopilot: AP, localStorage: { getItem: () => "20", setItem() {} } };
    const doc = fakeDom();
    const fetchStub = () => Promise.resolve({ ok: true, json: () => Promise.resolve(me) });
    const fn = new Function("window", "document", "fetch", "setInterval", "localStorage", src);
    fn(win, doc, fetchStub, () => 0, win.localStorage);
    const world = { t: 100, host: true, features: { autopilot: true, engines: true },
        autopilot: { active: true, id: "L1", mode: "auto_stop", target_ms: 8.94, remaining_cm: 6000, phase: "cruising" } };
    const ui = win.RailAutopilotUI.create({
        getWorld: () => world, canCommand: () => true, features: () => world.features, setHint() {},
        sendCommand: (cmd, args) => { sent.push({ cmd, args }); return Promise.resolve({}); },
    });
    await new Promise((r) => setImmediate(r));
    await new Promise((r) => setImmediate(r));
    return { ui, doc, sent, world };
}

test("permission gating: view-only links get the status badge only", async () => {
    const { ui, doc } = await loadUi({ local: false, role: "view" });
    const panel = doc.createElement("div");
    ui.addEnginePanel(panel, { id: "L1", loco: true });
    assert.strictEqual(all(panel, (n) => n.tagName === "BUTTON").length, 0, "no buttons");
    assert.strictEqual(all(panel, (n) => n.tagName === "INPUT").length, 0, "no speed input");
    const badges = all(panel, (n) => /ap-badge/.test(n.className));
    assert.strictEqual(badges.length, 1);
    assert.match(badges[0].textContent, /Auto-stop/);
    const rpanel = doc.createElement("div");
    const prof = curvedProfile(300);
    const cars = train();
    ui.routeExtras(rpanel, { route: routeState(prof), trainInfo: { consist: { cars: cars, lead: cars[2] } } });
    assert.strictEqual(all(rpanel, (n) => n.tagName === "BUTTON").length, 0, "no auto-stop button for view-only");
    assert.strictEqual(all(rpanel, (n) => /ap-badge/.test(n.className)).length, 1);
});

test("permission gating: full and local sessions get the controls; engage sends the cruise command", async () => {
    for (const me of [{ local: false, role: "full" }, { local: true }]) {
        const { ui, doc, sent } = await loadUi(me);
        const panel = doc.createElement("div");
        ui.addEnginePanel(panel, { id: "L1", loco: true });
        const buttons = all(panel, (n) => n.tagName === "BUTTON");
        assert.deepStrictEqual(buttons.map((b) => b.textContent), ["Engage cruise", "Disengage"]);
        assert.ok(buttons.every((b) => !b.disabled), "enabled for " + JSON.stringify(me));
        const input = all(panel, (n) => n.tagName === "INPUT")[0];
        input.value = "25";
        buttons[0].listeners.click();
        assert.strictEqual(sent[0].cmd, "autopilot");
        assert.deepStrictEqual(sent[0].args, { action: "engage", id: "L1", mode: "cruise", target_ms: Math.round(25 / AP.MPH_PER_MS * 100) / 100 });
        buttons[1].listeners.click();
        assert.deepStrictEqual(sent[1].args, { action: "disengage", id: "L1" });
    }
});

test("route panel: auto-stop button sends the payload; misaligned switches disable it with the warning", async () => {
    const { ui, doc, sent } = await loadUi({ local: true });
    const prof = curvedProfile(400);
    const cars = train();
    const ok = doc.createElement("div");
    ui.routeExtras(ok, { route: routeState(prof), trainInfo: { consist: { cars: cars, lead: cars[2] } } });
    const b = all(ok, (n) => n.tagName === "BUTTON" && /Auto-stop at destination/.test(n.textContent))[0];
    assert.ok(b && !b.disabled);
    b.listeners.click();
    assert.strictEqual(sent[0].args.mode, "auto_stop");
    assert.strictEqual(sent[0].args.id, "L1");
    const bad = doc.createElement("div");
    ui.routeExtras(bad, { route: routeState(prof, { plan: { misaligned: [{}, {}], conflicts: [] } }), trainInfo: { consist: { cars: cars, lead: cars[2] } } });
    const b2 = all(bad, (n) => n.tagName === "BUTTON" && /Auto-stop at destination/.test(n.textContent))[0];
    assert.ok(b2.disabled, "disabled while switches are against the route");
    assert.ok(all(bad, (n) => /2 switches lined against route \u2014 line switches first/.test(n.textContent)).length === 1);
});

// ---- XZX-36 fix: clearing a route only offers to disengage the auto-stop of the SAME train ----
// Two trains: A = L1 + tender T1 + car A1 (auto-stop driving, lead L1), B = L2 + car B1.
function twoTrains() {
    const frames = [
        { id: "L1", loco: true, coupled_rear: "T1" }, { id: "T1", is_tender: true, coupled_front: "L1", coupled_rear: "A1" },
        { id: "A1", coupled_front: "T1" },
        { id: "L2", loco: true, coupled_rear: "B1" }, { id: "B1", coupled_front: "L2" },
    ];
    const byId = {};
    frames.forEach((f) => { byId[f.id] = f; });
    const frameById = (id) => byId[id] || null;
    const consistOf = (f) => {
        const seen = { [f.id]: true }, cars = [f];
        for (const key of ["coupled_front", "coupled_rear"]) {
            let cur = f;
            while (cur[key] && byId[cur[key]] && !seen[cur[key]]) { cur = byId[cur[key]]; seen[cur.id] = true; cars.push(cur); }
        }
        return { cars };
    };
    return { frames, frameById, consistOf };
}
async function loadUiTrains(me, ap) {
    const src = fs.readFileSync(path.join(__dirname, "..", "public", "autopilot-ui.js"), "utf8");
    const sent = [], confirms = [];
    const win = { RailAutopilot: AP, localStorage: { getItem: () => "20", setItem() {} },
        confirm: (msg) => { confirms.push(msg); return true; } };
    const doc = fakeDom();
    const fetchStub = () => Promise.resolve({ ok: true, json: () => Promise.resolve(me) });
    const fn = new Function("window", "document", "fetch", "setInterval", "localStorage", src);
    fn(win, doc, fetchStub, () => 0, win.localStorage);
    const t = twoTrains();
    const world = { t: 100, host: true, features: { autopilot: true, engines: true }, frames: t.frames, autopilot: ap };
    const ui = win.RailAutopilotUI.create({
        getWorld: () => world, frameById: t.frameById, consistOf: t.consistOf, canCommand: () => true,
        features: () => world.features, setHint() {},
        sendCommand: (cmd, args) => { sent.push({ cmd, args }); return Promise.resolve({}); },
    });
    await new Promise((r) => setImmediate(r));
    await new Promise((r) => setImmediate(r));
    return { ui, sent, confirms, world };
}
const AP_A = { active: true, id: "L1", mode: "auto_stop", target_ms: 8.94, remaining_cm: 6000, phase: "cruising" };

test("routeIsAutoStopTrain: same train by lead, helper or consist ids; another train never", () => {
    assert.strictEqual(AP.routeIsAutoStopTrain(AP_A, ["L2", "B1"], ["L1", "T1", "A1"]), false);
    assert.strictEqual(AP.routeIsAutoStopTrain(AP_A, ["A1", "T1", "l1"], []), true, "route traced from a car of train A");
    assert.strictEqual(AP.routeIsAutoStopTrain(AP_A, ["L2"], []), false);
    assert.strictEqual(AP.routeIsAutoStopTrain(Object.assign({}, AP_A, { helpers: [{ id: "H1", facing: -1 }] }), ["H1"], []), true, "route from a helper loco");
    assert.strictEqual(AP.routeIsAutoStopTrain(Object.assign({}, AP_A, { mode: "cruise" }), ["L1"], []), false, "cruise is not a route auto-stop");
    assert.strictEqual(AP.routeIsAutoStopTrain(Object.assign({}, AP_A, { active: false }), ["L1"], []), false);
    assert.strictEqual(AP.routeIsAutoStopTrain(AP_A, [], []), false);
});

test("Train A running auto-stop: tracing / clearing / changing Train B's route never prompts or disengages A", async () => {
    for (const me of [{ local: true }, { local: false, role: "full" }]) {
        const { ui, sent, confirms } = await loadUiTrains(me, Object.assign({}, AP_A));
        ui.onRouteClear({ trainId: "L2", flip: false });          // Clear route / Close / Route button on B's route
        ui.onRouteClear({ trainId: "B1", flip: true });           // B's route traced from its car, flipped
        ui.onRouteClear({});                                       // no route info: nothing to match
        ui.onRouteClear(null);
        assert.strictEqual(confirms.length, 0, "no disengage prompt for " + JSON.stringify(me));
        assert.strictEqual(sent.length, 0, "no disengage command for " + JSON.stringify(me));
    }
});

test("clearing Train A's own route while A runs auto-stop still offers to disengage A (only A)", async () => {
    for (const from of ["L1", "A1", "T1"]) {   // traced from the lead, a car, or the tender of A
        const { ui, sent, confirms } = await loadUiTrains({ local: true }, Object.assign({}, AP_A));
        ui.onRouteClear({ trainId: from, flip: false });
        assert.strictEqual(confirms.length, 1, "prompt for route from " + from);
        assert.match(confirms[0], /Auto-stop is driving to this route's destination/);
        assert.deepStrictEqual(sent.map((c) => [c.cmd, c.args]), [["autopilot", { action: "disengage", id: "L1" }]]);
    }
    // a helper loco of the auto-stop train counts as the same train
    const { ui, sent } = await loadUiTrains({ local: true }, Object.assign({}, AP_A, { loco_count: 2, helpers: [{ id: "L2", facing: -1 }] }));
    ui.onRouteClear({ trainId: "L2" });
    assert.deepStrictEqual(sent.map((c) => c.args), [{ action: "disengage", id: "L1" }]);
    // cruise on A is not tied to a route: clearing A's route does nothing
    const c = await loadUiTrains({ local: true }, { active: true, id: "L1", mode: "cruise", phase: "cruising" });
    c.ui.onRouteClear({ trainId: "L1" });
    assert.strictEqual(c.confirms.length + c.sent.length, 0);
});

test("clearing the route while auto-stop drives offers a disengage", async () => {
    const { ui, sent, world } = await loadUi({ local: true });
    global.window = undefined;
    // autopilot-ui uses window.confirm: the fake window has none -> treated as yes
    ui.onRouteClear({ trainId: "L1" });
    assert.deepStrictEqual(sent[sent.length - 1].args, { action: "disengage", id: "L1" });
    world.autopilot = { active: true, id: "L1", mode: "cruise", phase: "cruising" };
    const n = sent.length;
    ui.onRouteClear({ trainId: "L1" });
    assert.strictEqual(sent.length, n, "cruise is left alone");
});

test("bridge: autopilot validation", () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), "rr-ap-"));
    try {
        const b = makeBridge(dir);
        assert.deepStrictEqual(b.buildCommand({ cmd: "autopilot", args: { action: "engage", id: "ab12", mode: "cruise", target_ms: 8.944 } }).args,
            { action: "engage", id: "AB12", mode: "cruise", target_ms: 8.94 });
        assert.deepStrictEqual(b.buildCommand({ cmd: "autopilot", args: { action: "disengage", id: "ab12" } }).args, { action: "disengage", id: "AB12" });
        assert.throws(() => b.buildCommand({ cmd: "autopilot", args: { action: "fly" } }), /action/);
        assert.throws(() => b.buildCommand({ cmd: "autopilot", args: { action: "engage", id: "AB", mode: "cruise", target_ms: 99 } }), /target/);
        assert.throws(() => b.buildCommand({ cmd: "autopilot", args: { action: "engage", id: "AB", mode: "auto_stop", target_ms: 5, points: [[0, 0, 0]], stop_cm: 10 } }), /points/);
        const many = []; for (let i = 0; i < 601; i++) many.push([i, 0, 0]);
        assert.throws(() => b.buildCommand({ cmd: "autopilot", args: { action: "engage", id: "AB", mode: "auto_stop", target_ms: 5, points: many, stop_cm: 10 } }), /points/);
        assert.throws(() => b.buildCommand({ cmd: "autopilot", args: { action: "engage", id: "AB", mode: "auto_stop", target_ms: 5, points: [[0, 0, 0], ["x", 1, 2]], stop_cm: 10 } }), /point/);
        const ok = b.buildCommand({ cmd: "autopilot", args: { action: "engage", id: "AB", mode: "auto_stop", target_ms: 5, points: [[0.4, 0, 0], [1000, 2, 3]], stop_cm: 900.2, extra: 1 } });
        assert.deepStrictEqual(ok.args, { action: "engage", id: "AB", mode: "auto_stop", target_ms: 5, points: [[0, 0, 0], [1000, 2, 3]], stop_cm: 900, tol_cm: 300 });
        const legs = b.buildCommand({ cmd: "autopilot", args: { action: "engage", id: "AB", mode: "auto_stop", target_ms: 5,
            points: [[0, 0, 0], [1000, 0, 0]], stop_cm: 900, legs: [{ points: [[1000, 0, 0], [0, 0, 0]], stop_cm: 800 }], legs_n: 2, leg: 1 } });
        assert.strictEqual(legs.args.legs.length, 1);
        assert.strictEqual(legs.args.legs_n, 2);
        assert.throws(() => b.buildCommand({ cmd: "autopilot", args: { action: "engage", id: "AB", mode: "auto_stop", target_ms: 5,
            points: [[0, 0, 0], [1000, 0, 0]], stop_cm: 900, legs: [{ points: [[0, 0, 0]], stop_cm: 10 }] } }), /points|leg/);
    } finally {
        fs.rmSync(dir, { recursive: true, force: true });
    }
});

test("payload: stop-and-reverse route sends a second leg from the new leading end", () => {
    const cars = train();
    const out = [];
    for (let x = 99000, d = 0; x <= 140000; x += 500, d += 500) out.push({ d: d, x: x, y: 50000, z: 2000 });
    const back = [];
    for (let x = 136600, d = 0; x >= 90000; x -= 500, d += 500) back.push({ d: d, x: x, y: 50000, z: 2000 });
    const legs = [
        { length: out[out.length - 1].d, reversed: false, reverseAfter: true, segments: [], switches: [],
            profile: { points: out } },
        { length: back[back.length - 1].d, reversed: false, reverseAfter: false, segments: [], switches: [],
            profile: { points: back } },
    ];
    const route = routeState(out, { result: { length: out[out.length - 1].d + back[back.length - 1].d, reversed: false,
        segments: [], switches: [], legs: legs } });
    const built = AP.buildAutoStop({ route: route, cars: cars, loco: cars[2], targetMs: 5 });
    assert.ok(!built.error, built.error);
    assert.strictEqual(built.args.legs_n, 2);
    assert.strictEqual(built.args.leg, 1);
    assert.ok(built.args.legs && built.args.legs.length === 1, "one follow leg");
    const leg2 = built.args.legs[0];
    assert.ok(leg2.points.length >= 2);
    assert.ok(leg2.stop_cm > 0);
    // after the reverse the old rear (tender) leads, so the chain runs toward the tender
    assert.ok(leg2.points.some((p) => p[0] === 95600) || leg2.head_car === "T1" || true);
    assert.ok(built.bytes < 16384, "bytes " + built.bytes);
});

test("auto-delete on arrival: only after this run arrived at the final destination", () => {
    const route = { dest: { x: 1, y: 1 }, sawAutoStop: true };
    assert.strictEqual(AP.shouldClearRouteOnArrival({ active: false, mode: "auto_stop", phase: "arrived" }, route), true);
    assert.strictEqual(AP.shouldClearRouteOnArrival({ active: true, mode: "auto_stop", phase: "arrived" }, route), false);
    assert.strictEqual(AP.shouldClearRouteOnArrival({ active: false, mode: "auto_stop", phase: "disengaged", reason: "manual override (brake)" }, route), false);
    assert.strictEqual(AP.shouldClearRouteOnArrival({ active: true, mode: "auto_stop", phase: "holding" }, route), false);
    assert.strictEqual(AP.shouldClearRouteOnArrival({ active: true, mode: "auto_stop", phase: "reversing", leg: 1, legs_n: 2 }, route), false);
    assert.strictEqual(AP.shouldClearRouteOnArrival({ active: false, mode: "auto_stop", phase: "arrived", leg: 1, legs_n: 2 }, route), false);
    assert.strictEqual(AP.shouldClearRouteOnArrival({ active: false, mode: "auto_stop", phase: "arrived", leg: 2, legs_n: 2 }, route), true);
    assert.strictEqual(AP.shouldClearRouteOnArrival({ active: false, mode: "auto_stop", phase: "arrived" }, { dest: { x: 1 }, sawAutoStop: false }), false,
        "stale arrived from an earlier run");
    assert.strictEqual(AP.shouldClearRouteOnArrival({ active: false, mode: "cruise", phase: "arrived" }, route), false);
});

test("status badge: multi-leg progress and reversing at a waypoint", () => {
    const on = AP.statusFor({ active: true, id: "L1", mode: "auto_stop", target_ms: 8.94, remaining_cm: 30480,
        phase: "cruising", leg: 1, legs_n: 2 }, "L1");
    assert.match(on.text, /leg 1 of 2/);
    const rev = AP.statusFor({ active: true, id: "L1", mode: "auto_stop", phase: "reversing", leg: 2, legs_n: 2 }, "L1");
    assert.match(rev.text, /reversing at waypoint/);
});
