// XZX-44 hold boiler pressure with the cutoff, map side: node --test RRMap/tests/cutoff.test.js
// steamText / isSteam / builders, the bridge's validation of the new fields, and autopilot-ui.js on a fake DOM
// (steam line, the Settings "Hold pressure (cutoff)" checkbox, permission gating, live toggle vs. preference for the next engage).
// Writes only to a temp folder (never the live bridge).
"use strict";
const test = require("node:test");
const assert = require("node:assert");
const fs = require("fs");
const os = require("os");
const path = require("path");
const AP = require("../public/autopilot.js");
const makeBridge = require("../bridge.js");

const STEAM = { id: "L1", loco: true, boiler: { pressure: 150, pressure_max: 160 } };
const DIESELISH = { id: "L2", loco: true, boiler: null };

test("isSteam: a boiler with a max pressure", () => {
    assert.strictEqual(AP.isSteam(STEAM), true);
    assert.strictEqual(AP.isSteam(DIESELISH), false);
    assert.strictEqual(AP.isSteam({ boiler: { pressure: 100 } }), false);
    assert.strictEqual(AP.isSteam(null), false);
});

test("steamText: cutoff %, boiler psi of max, state; empty without a boiler", () => {
    assert.strictEqual(AP.steamText({ cutoff: 0.62, boiler_psi: 127.6, boiler_max_psi: 160, cutoff_state: "saving steam" }),
        "Cutoff 62% \u00b7 Boiler 128 psi (of 160) \u00b7 notching back to save steam");
    assert.strictEqual(AP.steamText({ cutoff: 0.8, boiler_psi: 160, boiler_max_psi: 160, cutoff_state: "full" }), "Cutoff 80% \u00b7 Boiler 160 psi (of 160)");
    assert.strictEqual(AP.steamText({ cutoff: 0.2, boiler_psi: 100, boiler_max_psi: 130, cutoff_state: "at floor" }), "Cutoff 20% \u00b7 Boiler 100 psi (of 130) \u00b7 at the shortest cutoff");
    assert.match(AP.steamText({ cutoff: 0.5, boiler_psi: 140, boiler_max_psi: 160, cutoff_state: "off" }), /hold off$/);
    assert.match(AP.steamText({ cutoff: 0.5, boiler_psi: 140, boiler_max_psi: 160, cutoff_state: "setter failed" }), /did not respond/);
    assert.strictEqual(AP.steamText({ cutoff: 0.6, cutoff_state: "no boiler" }), "");
    assert.strictEqual(AP.steamText({ active: true, mode: "cruise" }), "", "older RRWorld: no fields, no line");
    assert.strictEqual(AP.steamText(null), "");
    assert.strictEqual(AP.steamText({ cutoff: 0.8, boiler_psi: 150, boiler_max_psi: 160, cutoff_state: "holding 80%" }), "Cutoff 80% \u00b7 Boiler 150 psi (of 160) \u00b7 holding 80%");
    assert.strictEqual(AP.steamText({ cutoff: 0.95, boiler_psi: 150, boiler_max_psi: 160, cutoff_state: "extra power" }), "Cutoff 95% \u00b7 Boiler 150 psi (of 160) \u00b7 extra power");
    assert.match(AP.steamText({ cutoff: 0.9, boiler_psi: 150, boiler_max_psi: 160, cutoff_state: "easing to 80%" }), /easing back to 80%$/);
    assert.strictEqual(AP.steamLow({ boiler_pct: 84 }), true);
    assert.strictEqual(AP.steamLow({ boiler_pct: 79 }), true);
    assert.strictEqual(AP.steamLow({ boiler_pct: 92 }), false);
    assert.strictEqual(AP.holdLabel(true), "Hold pressure (cutoff): ON");
    assert.strictEqual(AP.holdLabel(false), "Hold pressure (cutoff): OFF");
});

test("builders: cruise / auto-stop carry hold_pressure only when given; hold_pressure command", () => {
    assert.deepStrictEqual(AP.buildCruise("L1", 8).args, { action: "engage", id: "L1", mode: "cruise", target_ms: 8 });
    assert.deepStrictEqual(AP.buildCruise("L1", 8, false).args, { action: "engage", id: "L1", mode: "cruise", target_ms: 8, hold_pressure: false });
    assert.deepStrictEqual(AP.buildHoldPressure("L1", true).args, { action: "hold_pressure", id: "L1", enabled: true });
    assert.ok(AP.buildHoldPressure("L1", "yes").error);
    assert.ok(AP.buildHoldPressure(null, true).error);
});

test("bridge: hold_pressure action and engage field validated", () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), "rl-cutoff-"));
    try {
        const b = makeBridge(dir);
        assert.deepStrictEqual(b.buildCommand({ cmd: "autopilot", args: { action: "hold_pressure", id: "ab12", enabled: false } }).args,
            { action: "hold_pressure", id: "AB12", enabled: false });
        assert.throws(() => b.buildCommand({ cmd: "autopilot", args: { action: "hold_pressure", id: "ab12", enabled: "no" } }), /enabled/);
        assert.throws(() => b.buildCommand({ cmd: "autopilot", args: { action: "hold_pressure", enabled: true } }));
        assert.deepStrictEqual(b.buildCommand({ cmd: "autopilot", args: { action: "engage", id: "ab12", mode: "cruise", target_ms: 8, hold_pressure: true } }).args,
            { action: "engage", id: "AB12", mode: "cruise", target_ms: 8, hold_pressure: true });
        assert.throws(() => b.buildCommand({ cmd: "autopilot", args: { action: "engage", id: "ab12", mode: "cruise", target_ms: 8, hold_pressure: 1 } }), /hold_pressure/);
        assert.deepStrictEqual(b.buildCommand({ cmd: "autopilot", args: { action: "engage", id: "ab12", mode: "cruise", target_ms: 8 } }).args,
            { action: "engage", id: "AB12", mode: "cruise", target_ms: 8 }, "no field when the map does not send one");
    } finally {
        fs.rmSync(dir, { recursive: true, force: true });
    }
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
async function loadUi(me, autopilots, opts) {
    opts = opts || {};
    const src = fs.readFileSync(path.join(__dirname, "..", "public", "autopilot-ui.js"), "utf8");
    const sent = [], hints = [];
    const store = opts.store || {};
    const ls = { getItem: (k) => (k in store ? store[k] : null), setItem: (k, v) => { store[k] = String(v); } };
    const win = { RailAutopilot: AP, localStorage: ls };
    const doc = fakeDom();
    const fetchStub = () => Promise.resolve({ ok: true, json: () => Promise.resolve(me) });
    const fn = new Function("window", "document", "fetch", "setInterval", "localStorage", src);
    fn(win, doc, fetchStub, () => 0, ls);
    const world = { t: 100, host: true, features: { autopilot: true, engines: true }, autopilots: autopilots || [] };
    const frames = { L1: STEAM, L2: DIESELISH };
    const ui = win.RailAutopilotUI.create({
        getWorld: () => world, canCommand: () => opts.canCommand !== false, features: () => world.features, setHint(m) { hints.push(m); },
        frameById: (id) => frames[id] || null,
        sendCommand: (cmd, args) => { sent.push({ cmd, args }); return Promise.resolve({}); },
    });
    await new Promise((r) => setImmediate(r));
    await new Promise((r) => setImmediate(r));
    return { ui, doc, sent, hints, world, store, refresh: () => ui.refresh() };
}
const RUN = { active: true, id: "L1", mode: "cruise", target_ms: 8.94, phase: "cruising", loco_count: 1,
    hold_pressure: true, cutoff_state: "saving steam", cutoff: 0.55, cutoff_max: 0.8, cutoff_min: 0.2, boiler_psi: 121.4, boiler_max_psi: 160, boiler_pct: 76 };

test("Settings: Hold pressure checkbox for full / local sessions; steam line stays on the loco panel", async () => {
    for (const me of [{ local: true }, { local: false, role: "full" }]) {
        const { ui, doc } = await loadUi(me, [RUN]);
        const panel = doc.createElement("div");
        ui.addEnginePanel(panel, STEAM);
        const line = all(panel, (n) => /ap-steam/.test(n.className))[0];
        assert.ok(line && !line.hidden);
        assert.strictEqual(line.textContent, "Cutoff 55% \u00b7 Boiler 121 psi (of 160) \u00b7 notching back to save steam");
        assert.match(line.className, /low/);
        assert.strictEqual(all(panel, (n) => /Hold pressure/.test(n.textContent || "")).length, 0, "not on the loco panel");
        const other = doc.createElement("div");
        ui.addEnginePanel(other, DIESELISH);
        assert.strictEqual(all(other, (n) => /Hold pressure/.test(n.textContent || "")).length, 0, "no switch on a loco without a boiler");
        const box = doc.getElementById("ap-settings");
        assert.strictEqual(box.hidden, false, "Settings section shown for " + JSON.stringify(me));
        const sw = doc.getElementById("ap-hold-pressure");
        assert.strictEqual(sw.type, "checkbox");
        assert.strictEqual(sw.checked, true, "default ON, and the running train agrees");
        assert.ok(!sw.disabled);
        assert.match(sw.title, /reverser \(cutoff\)/);
        assert.match(doc.getElementById("ap-hold-label").textContent, /Hold pressure \(cutoff\)/);
        assert.strictEqual(doc.getElementById("ap-curve-label").hidden, true, "curve control stays hidden without features.curve");
    }
    const view = await loadUi({ local: false, role: "view" }, [RUN]);
    const panel = view.doc.createElement("div");
    view.ui.addEnginePanel(panel, STEAM);
    assert.strictEqual(all(panel, (n) => n.tagName === "BUTTON").length, 0, "view-only: no switch");
    assert.match(all(panel, (n) => /ap-steam/.test(n.className))[0].textContent, /Cutoff 55%/, "view-only still sees the line");
    assert.strictEqual(view.doc.getElementById("ap-settings").hidden, true, "view-only: Settings section hidden");
});

test("Settings while the train runs: sends hold_pressure for that train; the checkbox follows world.json", async () => {
    const { ui, doc, sent, world, store } = await loadUi({ local: true }, [Object.assign({}, RUN)]);
    const panel = doc.createElement("div");
    ui.addEnginePanel(panel, STEAM);
    const sw = doc.getElementById("ap-hold-pressure");
    flip(sw);
    assert.deepStrictEqual(sent[sent.length - 1], { cmd: "autopilot", args: { action: "hold_pressure", id: "L1", enabled: false } });
    assert.strictEqual(sw.checked, false, "shows the pending value at once");
    assert.strictEqual(store["raillink.autopilot.holdPressure"], "off");
    world.autopilots = [Object.assign({}, RUN, { hold_pressure: false, cutoff_state: "off" })];
    ui.refresh();
    assert.strictEqual(sw.checked, false);
    assert.match(all(panel, (n) => /ap-steam/.test(n.className))[0].textContent, /hold off/);
});

test("Settings with no autopilot running: a preference carried by the next engage (steam locos only)", async () => {
    const { ui, doc, sent, hints } = await loadUi({ local: true }, []);
    const panel = doc.createElement("div");
    ui.addEnginePanel(panel, STEAM);
    const line = all(panel, (n) => /ap-steam/.test(n.className))[0];
    assert.ok(line.hidden, "no line while nothing runs");
    const sw = doc.getElementById("ap-hold-pressure");
    assert.strictEqual(sw.checked, true, "default ON");
    const engage = all(panel, (n) => n.tagName === "BUTTON" && n.textContent === "Engage cruise")[0];
    engage.listeners.click();
    assert.strictEqual(sent[0].args.hold_pressure, true);
    flip(sw);
    assert.strictEqual(sent.length, 1, "nothing sent: no train running");
    assert.strictEqual(sw.checked, false);
    assert.match(hints[hints.length - 1], /next cruise \/ auto-stop on a steam loco/);
    engage.listeners.click();
    assert.strictEqual(sent[1].args.hold_pressure, false);
    const p2 = doc.createElement("div");
    ui.addEnginePanel(p2, DIESELISH);
    all(p2, (n) => n.tagName === "BUTTON" && n.textContent === "Engage cruise")[0].listeners.click();
    assert.ok(!("hold_pressure" in sent[2].args), "no field for a loco without a boiler");
});

test("route panel has no hold switch; auto-stop carries the Settings preference", async () => {
    const { ui, doc, sent } = await loadUi({ local: true }, []);
    const prof = [];
    for (let i = 0; i <= 60; i++) prof.push({ d: i * 500, x: 100000 + i * 500, y: 50000, z: 2000, grade: 0 });
    const cars = [{ id: "A1", x: 99000, y: 50000, z: 2000, mass_kg: 15000 }, Object.assign({}, STEAM, { x: 97800, y: 50000, z: 2000, mass_kg: 57000 })];
    const route = { flip: false, result: { length: 30000, reversed: false, segments: [], switches: [] },
        plan: { switches: [], aligned: 0, misaligned: [], conflicts: [], commands: [] }, profile: { points: prof } };
    const rp = doc.createElement("div");
    ui.routeExtras(rp, { route: route, trainInfo: { consist: { cars: cars, lead: cars[1] } } });
    assert.strictEqual(all(rp, (n) => /Hold pressure/.test(n.textContent || "")).length, 0);
    flip(doc.getElementById("ap-hold-pressure"));
    const b = all(rp, (n) => n.tagName === "BUTTON" && /Auto-stop at destination/.test(n.textContent))[0];
    b.listeners.click();
    assert.strictEqual(sent[0].args.mode, "auto_stop");
    assert.strictEqual(sent[0].args.hold_pressure, false);
});

test("Settings applies hold_pressure to every running steam train, and skips a loco with no boiler", async () => {
    const runs = [
        Object.assign({}, RUN, { id: "L1" }),
        Object.assign({}, RUN, { id: "L2", cutoff_state: "no boiler" }),
        Object.assign({}, RUN, { id: "L3" }),
    ];
    const { doc, sent } = await loadUi({ local: true }, runs);
    flip(doc.getElementById("ap-hold-pressure"));
    const cmds = sent.filter((s) => s.args.action === "hold_pressure").map((s) => s.args);
    assert.deepStrictEqual(cmds, [
        { action: "hold_pressure", id: "L1", enabled: false },
        { action: "hold_pressure", id: "L3", enabled: false },
    ]);
});

test("one running train wins the checkbox over a different saved preference; watching does not rewrite it", async () => {
    const { ui, doc, world, store } = await loadUi({ local: true }, []);
    const sw = doc.getElementById("ap-hold-pressure");
    flip(sw);
    assert.strictEqual(store["raillink.autopilot.holdPressure"], "off");
    world.autopilots = [Object.assign({}, RUN)];
    ui.refresh();
    assert.strictEqual(sw.checked, true, "follows the running train");
    assert.strictEqual(store["raillink.autopilot.holdPressure"], "off");
});

test("when running trains disagree, the checkbox stays on the saved preference", async () => {
    const { ui, doc, world } = await loadUi({ local: true }, []);
    const sw = doc.getElementById("ap-hold-pressure");
    flip(sw);
    world.autopilots = [
        Object.assign({}, RUN, { id: "L1", hold_pressure: true }),
        Object.assign({}, RUN, { id: "L3", hold_pressure: false, cutoff_state: "off" }),
    ];
    ui.refresh();
    assert.strictEqual(sw.checked, false);
});

test("saved hold preference is off on the next page, and the checkbox is disabled when commands are unavailable", async () => {
    const store = { "raillink.autopilot.holdPressure": "off" };
    const kept = await loadUi({ local: true }, [], { store: store });
    assert.strictEqual(kept.doc.getElementById("ap-hold-pressure").checked, false);
    const blocked = await loadUi({ local: true }, [], { canCommand: false });
    const sw = blocked.doc.getElementById("ap-hold-pressure");
    assert.strictEqual(sw.disabled, true);
    assert.match(sw.title, /host a loaded world/);
    sw.checked = false;
    sw.listeners.change();
    assert.strictEqual(blocked.sent.length, 0);
    assert.strictEqual(sw.checked, true, "reverted to the preference");
    assert.match(blocked.hints[0], /host a loaded world/);
});

test("index.html puts both autopilot controls in Settings", () => {
    const html = fs.readFileSync(path.join(__dirname, "..", "public", "index.html"), "utf8");
    const at = html.indexOf('id="settings"');
    const settings = html.slice(at, html.indexOf("</aside>", at));
    assert.ok(settings.indexOf('id="ap-settings"') > settings.indexOf('id="colors-reset"'));
    assert.match(settings, /id="ap-settings" hidden/);
    assert.match(settings, /Hold pressure \(cutoff\)/);
    assert.match(settings, /id="ap-hold-pressure" type="checkbox" checked/);
    assert.match(settings, /Slow for sharp curves/);
    assert.match(settings, /id="ap-curve-label" hidden/);
    assert.match(settings, /id="ap-curve-slowdown" type="checkbox" checked/);
    assert.match(settings, /steam locomotives only/);
    const css = fs.readFileSync(path.join(__dirname, "..", "public", "map.css"), "utf8");
    assert.match(css, /#ap-settings\[hidden\]/);
    assert.match(css, /#ap-settings \[hidden\][\s\S]*display:\s*none !important/);
});
