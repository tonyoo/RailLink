// XZX-36: cruise control and auto-stop controls on the map.
//   Loco panel: target speed (mph), Engage cruise, Disengage, live status badge.
//   Route panel: "Auto-stop at destination" (off while switches are lined against the route), status badge.
//   Settings: "Hold pressure (cutoff)" (XZX-44) and "Slow for sharp curves" (XZX-48).
// Only the local browser and full-control links get the buttons; view-only links see the badge.
// The game side (RRWorld autopilot.lua) does the driving; this file only sends "autopilot" commands and shows
// world.autopilot. Pure logic lives in autopilot.js (window.RailAutopilot).
(function () {
    "use strict";
    var A = window.RailAutopilot;
    var KEY = "raillink.autopilot.mph";
    var KEY_TRAINS = "raillink.autopilot.mphByTrain";   // XZX-56: cruise target per train { loco id: mph }
    var KEY_HOLD = "raillink.autopilot.holdPressure";   // XZX-44: "off" = engage with the cutoff hold off
    var KEY_CURVE = "raillink.autopilot.curve";         // XZX-48: "off" = engage without slowing for sharp curves
    // Titles match the old panel switches. Settings checkboxes use the same wording.
    var HOLD_TITLE = "While cruise or auto-stop drives, shorten the reverser (cutoff) when the boiler pressure falls under 80% and let it back out when the pressure recovers. Never changes direction or goes through neutral; moving the reverser yourself still takes over.";
    var CURVE_TITLE = "Brake before sharp curves so the train enters them at sqrt(1.0 m/s\u00b2 \u00d7 radius) (100 m radius: 22 mph, 50 m: 16 mph, never under 5 mph; curves wider than 300 m are ignored) and hold that speed until the last car has left the curve.";
    var AHEAD_EVERY_MS = 3000;     // XZX-48: rebuild the curve profile of a cruise with no route at most this often
    var AHEAD_MOVE_CM = 40000;     // ... and resend it once the loco is 400 m from where it was built

    function el(tag, cls, text) {
        var n = document.createElement(tag);
        if (cls) n.className = cls;
        if (text != null) n.textContent = text;
        return n;
    }
    function button(parent, text, onClick, opts) {
        var b = el("button", opts && opts.cls, text);
        b.type = "button";
        if (opts && opts.disabled) b.disabled = true;
        if (opts && opts.title) b.title = opts.title;
        b.addEventListener("click", onClick);
        parent.appendChild(b);
        return b;
    }

    // host: { getWorld, frameById, consistOf, sendCommand, canCommand, features, setHint, routeState }
    function create(host) {
        if (!A) return null;
        var role = { local: true, role: "full", known: false };
        var lastMsg = "";
        var badges = [];     // { node, id }
        var multis = [];     // XZX-39: "Active autopilots (N)" rows { node, pill, dis }

        fetch("/api/me", { cache: "no-store" }).then(function (r) { return r.ok ? r.json() : null; }).then(function (doc) {
            if (doc) role = { local: !!doc.local, role: doc.role || (doc.local ? "full" : "view"), known: true };
            paintSettings();
        }).catch(function () { paintSettings(); });

        function okMph(v) { v = Number(v); return isFinite(v) && v >= 2 && v <= 45 ? v : null; }
        // The target used before XZX-56 (one value for every train): the default for a train with no target of its own.
        function legacyMph() {
            var v = okMph(window.localStorage && localStorage.getItem(KEY));
            return v == null ? 15 : v;
        }
        // XZX-56: the cruise target is per train, kept in localStorage KEY_TRAINS = { loco id: mph }.
        function up(id) { return id == null ? "" : String(id).toUpperCase(); }
        function trainMap() {
            try {
                var raw = window.localStorage ? localStorage.getItem(KEY_TRAINS) : null;
                var m = raw ? JSON.parse(raw) : null;
                return m && typeof m === "object" && !Array.isArray(m) ? m : {};
            } catch (e) { return {}; }
        }
        // Every loco id of the train `id` belongs to (the loco, its coupled locos, MU locos, the autopilot lead and
        // its helpers), so an MU consist shares one target whichever of its locos is selected or engaged.
        function trainLocoIds(id) {
            var ids = [], seen = {}, lead = null;
            function add(x) { var k = up(x); if (k && !seen[k]) { seen[k] = true; ids.push(k); } }
            function addAll(list) { (list || []).forEach(function (x) { add(x && typeof x === "object" ? x.id : x); }); }
            add(id);
            var w = world();
            var f = id != null && host.frameById ? host.frameById(id) : null;
            var c = f && host.consistOf ? host.consistOf(f) : null;
            ((c && c.cars) || []).forEach(function (car) { if (car && car.loco) add(car.id); });
            var MU = window.RailMU;
            var mc = MU && MU.consistFor ? MU.consistFor(w, id) : null;
            if (mc) addAll(mc.locos);
            // locos found so far may belong to an autopilot engaged from another loco of the train
            var e = A.entryFor ? A.entryFor(w, ids) : null;
            if (e) { add(e.id); addAll(e.helpers); addAll(e.loco_ids); lead = up(e.id) || null; }
            // the train's lead: the loco its autopilot drives from, else the consist's lead loco, else the MU list's first
            if (!lead && c && c.lead && c.lead.loco) lead = up(c.lead.id) || null;
            if (!lead && mc && mc.locos && mc.locos[0]) lead = up(mc.locos[0].id) || null;
            ids.lead = lead && seen[lead] ? lead : null;
            return ids;
        }
        // This train's target (mph): its own stored value (the selected loco's first, then another loco of the
        // train), else the old shared value, else 15. Reading never changes any stored value.
        function storedMph(id) {
            if (id == null || id === "") return legacyMph();
            var m = trainMap(), ids = trainLocoIds(id);
            // MU: the lead's target first, so every loco of the consist shows the same one
            var lv = ids.lead ? okMph(m[ids.lead]) : null;
            if (lv != null) return lv;
            for (var i = 0; i < ids.length; i++) {
                var v = okMph(m[ids[i]]);
                if (v != null) return v;
            }
            return legacyMph();
        }
        // Stores v for this train only (under each of its loco ids); other trains keep theirs.
        function storeMph(v, id) {
            v = okMph(v);
            if (v == null || id == null || id === "") return;
            var m = trainMap();
            trainLocoIds(id).forEach(function (k) { m[k] = v; });
            try { localStorage.setItem(KEY_TRAINS, JSON.stringify(m)); } catch (e) { /* private mode */ }
        }
        function world() { return host.getWorld() || null; }
        // XZX-44: the cutoff pressure hold preference for the next engage (on unless switched off)
        function storedHold() {
            var v = window.localStorage ? localStorage.getItem(KEY_HOLD) : null;
            return v !== "off";
        }
        function storeHold(on) {
            try { localStorage.setItem(KEY_HOLD, on ? "on" : "off"); } catch (e) { /* private mode */ }
        }
        // XZX-48: slow for sharp curves on the next engage (on unless switched off)
        function storedCurve() {
            var v = window.localStorage ? localStorage.getItem(KEY_CURVE) : null;
            return v !== "off";
        }
        function storeCurve(on) {
            try { localStorage.setItem(KEY_CURVE, on ? "on" : "off"); } catch (e) { /* private mode */ }
        }
        function curveOn() { var f = host.features ? host.features() : {}; return !!(f && f.curve === true && window.RailCurve); }
        function byId(id) {
            try { return document.getElementById(id); } catch (e) { return null; }
        }
        // Settings checkboxes (index.html #ap-settings). One preference for every train.
        var settingsBox = byId("ap-settings");
        var holdInput = byId("ap-hold-pressure");
        var holdLabel = byId("ap-hold-label");
        var curveInput = byId("ap-curve-slowdown");
        var curveLabelEl = byId("ap-curve-label");
        var holdPending = { v: null, until: 0 };
        var curvePending = { v: null, until: 0 };
        function uniqAutopilots(list) {
            var seen = {}, out = [];
            (list || []).forEach(function (e) {
                if (!e || e.id == null) return;
                var k = String(e.id).toUpperCase();
                if (seen[k]) return;
                seen[k] = true;
                out.push(e);
            });
            return out;
        }
        // Steam trains whose autopilot reports a cutoff hold (a diesel / "no boiler" entry is left out).
        function holdTargets() {
            return uniqAutopilots(A.activeAutopilots(world()).filter(function (e) {
                return typeof e.hold_pressure === "boolean" && e.cutoff_state !== "no boiler";
            }));
        }
        function curveTargets() {
            if (!curveOn()) return [];
            return uniqAutopilots(A.activeAutopilots(world()).filter(function (e) {
                return typeof e.curve_slowdown === "boolean";
            }));
        }
        // The value the checkbox shows: a just-sent change, else the running trains when they all agree,
        // else the saved preference. null from agreedLive means "use the preference".
        function agreedLive(list, key, pending) {
            var now = Date.now();
            if (!list.length) { pending.v = null; return null; }
            var first = list[0][key];
            var same = list.every(function (e) { return e[key] === first; });
            if (pending.v !== null && ((same && first === pending.v) || now > pending.until)) pending.v = null;
            if (pending.v !== null) return pending.v;
            if (same && typeof first === "boolean") return first;
            return null;
        }
        function holdShown() {
            var live = agreedLive(holdTargets(), "hold_pressure", holdPending);
            return live === null ? storedHold() : live;
        }
        function curveShown() {
            var live = agreedLive(curveTargets(), "curve_slowdown", curvePending);
            return live === null ? storedCurve() : live;
        }
        function paintSettings() {
            if (!settingsBox) return;
            var show = A.canControl(role);
            settingsBox.hidden = !show;
            if (!show) return;
            var why = whyNot();
            if (holdInput) {
                var on = holdShown();
                if (holdInput.checked !== on) holdInput.checked = on;
                holdInput.disabled = !!why;
                var ht = why || HOLD_TITLE;
                holdInput.title = ht;
                if (holdLabel) holdLabel.title = ht;
            }
            if (curveLabelEl) {
                var available = curveOn();
                curveLabelEl.hidden = !available;
                if (curveInput && available) {
                    var cv = curveShown();
                    if (curveInput.checked !== cv) curveInput.checked = cv;
                    curveInput.disabled = !!why;
                    var ct = why || CURVE_TITLE;
                    curveInput.title = ct;
                    curveLabelEl.title = ct;
                }
            }
        }
        function applyToggle(input, store, targets, pending, build, labels) {
            var why = whyNot();
            if (why) { host.setHint(why); paintSettings(); return; }
            var want = !!(input && input.checked);
            store(want);
            if (!targets.length) {
                pending.v = null;
                host.setHint(labels.pref(want));
                paintSettings();
                return;
            }
            var sentN = 0, err = "";
            targets.forEach(function (e) {
                var built = build(e.id, want);
                if (built.error) { err = built.error; return; }
                sentN++;
                send(built.args, labels.live(want));
            });
            if (!sentN) { host.setHint(labels.err(err || "not sent")); paintSettings(); return; }
            pending.v = want;
            pending.until = Date.now() + 6000;
            paintSettings();
        }
        function applyHold() {
            applyToggle(holdInput, storeHold, holdTargets(), holdPending, A.buildHoldPressure, {
                pref: function (want) { return "Hold pressure (cutoff) " + (want ? "on" : "off") + " for the next cruise / auto-stop on a steam loco."; },
                live: function (want) { return "Hold pressure " + (want ? "on" : "off"); },
                err: function (msg) { return "Hold pressure: " + msg; }
            });
        }
        function applyCurve() {
            applyToggle(curveInput, storeCurve, curveTargets(), curvePending, A.buildCurveSlowdown, {
                pref: function (want) { return "Slow for sharp curves " + (want ? "on" : "off") + " for the next cruise / auto-stop."; },
                live: function (want) { return "Slow for sharp curves " + (want ? "on" : "off"); },
                err: function (msg) { return "Slow for sharp curves: " + msg; }
            });
        }
        if (holdInput && !holdInput._apWired) { holdInput._apWired = true; holdInput.addEventListener("change", applyHold); }
        if (curveInput && !curveInput._apWired) { curveInput._apWired = true; curveInput.addEventListener("change", applyCurve); }
        paintSettings();
        function frameIsSteam(id) {
            var f = host.frameById ? host.frameById(id) : null;
            return A.isSteam(f);
        }
        function nowSec() {
            var w = host.getWorld();
            return w && w.t ? Number(w.t) : Math.floor(Date.now() / 1000);
        }
        // Why the buttons are off ("" = usable).
        function whyNot() {
            if (!A.canControl(role)) return "View-only link: the autopilot needs a full-control link.";
            if (!host.canCommand()) return "The autopilot works while you host a loaded world.";
            var f = host.features();
            if (f.autopilot !== true) return "The autopilot needs the XZX-36 RRWorld build (restart the game to load it).";
            if (f.engines === false) return "Engine commands are turned off in this RRWorld build.";
            return "";
        }
        // XZX-45: RRWorld lines switches as the train approaches and holds short for shared track
        function dispatchOn() { var f = host.features ? host.features() : {}; return !!(f && f.dispatch === true && window.RailDispatch); }
        // The route shown for this loco's train (route panel), with the train in route order: { route, cars } or null
        function routeOf(locoId) {
            var rt = host.routeForTrain ? host.routeForTrain(locoId) : null;
            if (!rt || !rt.dest || !rt.result || rt.result.error) return null;
            var f = host.frameById ? host.frameById(locoId) : null;
            var c = f && host.consistOf ? host.consistOf(f) : null;
            if (!c || !c.cars) return null;
            var cars = c.cars.slice();
            if (rt.flip) cars.reverse();
            return { route: rt, cars: cars };
        }

        function badge(parent, id) {
            var b = el("div", "ap-badge off", "");
            b.setAttribute("role", "status");
            parent.appendChild(b);
            var entry = { node: b, id: id, dis: null, why: "", steam: null };
            // XZX-44: "Cutoff NN% · Boiler NN psi (of MM)" under the badge while this train's autopilot reports it
            var sl = el("div", "ap-steam", "");
            sl.hidden = true;
            parent.appendChild(sl);
            entry.steam = sl;
            badges.push(entry);
            paint(entry);
            return entry;
        }
        function paint(entry) {
            var node = entry.node;
            var st = A.statusForWorld(world(), entry.id, nowSec(), trainName);   // XZX-39: this train's own autopilot; XZX-45: hold text
            // the Disengage button follows the live status (the panel is not rebuilt while it has focus)
            if (entry.dis) entry.dis.disabled = !!entry.why || !st.active;
            var text = st.text + (!st.active && lastMsg ? lastMsg : "");
            if (node.textContent !== text) node.textContent = text;
            var cls = "ap-badge " + st.cls;
            if (node.className !== cls) node.className = cls;
            // XZX-44: steam line under the badge (the hold switch is in Settings)
            var e = st.entry || null;
            var stxt = e ? A.steamText(e) : "";
            // XZX-47: autofire on the same line
            var ftxt = e && A.fireText ? A.fireText(e) : "";
            if (ftxt) stxt = stxt ? stxt + " \u00b7 " + ftxt : ftxt;
            if (entry.steam) {
                if (entry.steam.textContent !== stxt) entry.steam.textContent = stxt;
                entry.steam.hidden = !stxt;
                var scls = "ap-steam" + (A.steamLow(e) || (A.fireLow && A.fireLow(e)) ? " low" : "");
                if (entry.steam.className !== scls) entry.steam.className = scls;
            }
        }
        // ---- XZX-48: curve profile for a cruise with no route (the track around the loco, from this page) ----
        // Sent when RRWorld has no profile for the train (none yet, or it left the last one), when the loco is 400 m
        // from where the last one was built, or when a switch on it changed. Several open pages may each send.
        var ahead = {};   // loco id -> { t, sig, at: {x, y}, sw: [{ id, state }], pending }
        function aheadTick() {
            if (!curveOn() || !A.canControl(role) || !host.canCommand() || !host.trackContext) return;
            var w = world(), now = Date.now();
            A.activeAutopilots(w).forEach(function (e) {
                var id = String(e.id).toUpperCase();
                if (e.mode !== "cruise" || e.has_route || e.curve_slowdown === false) { delete ahead[id]; return; }
                var a = ahead[id] || (ahead[id] = { t: 0, sig: null, at: null, sw: null, pending: false });
                if (a.pending || now - a.t < AHEAD_EVERY_MS) return;
                var f = host.frameById ? host.frameById(e.id) : null;
                if (!f || f.x == null) return;
                var tc = host.trackContext();
                if (!tc) return;
                var have = typeof e.curve_ahead_sig === "string" && e.curve_ahead_sig !== "";
                var moved = !a.at || Math.hypot(f.x - a.at.x, f.y - a.at.y) > AHEAD_MOVE_CM;
                var swChanged = !!(a.sw && a.sw.some(function (s) { return tc.stateOf(s.id) !== s.state; }));
                if (have && !moved && !swChanged) return;
                a.t = now;
                var c = host.consistOf ? host.consistOf(f) : null;
                var b = A.buildCurveAhead(e.id, { graph: tc.graph, stateOf: tc.stateOf, loco: f, cars: c && c.cars ? c.cars : [f] });
                if (b.error) return;
                // quiet: no ack slot (a command you just clicked keeps its answer), no hint; RRWorld's
                // curve_ahead_sig in world.json says whether it took the profile
                a.sig = b.sig; a.at = { x: f.x, y: f.y }; a.sw = b.switches;
                a.t = now + AHEAD_EVERY_MS;   // next look in ~6 s
                a.pending = true;
                Promise.resolve(host.sendCommand("autopilot", b.args, { quiet: true }))
                    .then(function (res) { a.pending = false; if (!res) a.t = Date.now() + 7000; })
                    .catch(function () { a.pending = false; a.t = Date.now() + 7000; });
            });
            Object.keys(ahead).forEach(function (id) {
                if (!A.activeAutopilots(w).some(function (e) { return String(e.id).toUpperCase() === id; })) delete ahead[id];
            });
        }
        function refresh() {
            try { aheadTick(); } catch (err) { /* never break the badges */ }
            try { paintSettings(); } catch (err) { /* never break the badges */ }
            badges = badges.filter(function (b) { return document.body.contains(b.node); });
            badges.forEach(paint);
            multis = multis.filter(function (m) { return document.body.contains(m.node); });
            multis.forEach(paintMulti);
        }
        // XZX-39: with 2+ trains on autopilot, a pill with the count and (host / full control) "Disengage all".
        // Built only while 2+ trains are on autopilot (emptied again when fewer are).
        function multiBar(parent) {
            var node = el("div", "ap-multi");
            node.hidden = true;
            var m = { node: node, pill: null, dis: null, ro: null };
            parent.appendChild(node);
            multis.push(m);
            paintMulti(m);
            return m;
        }
        function paintMulti(m) {
            var label = A.multiLabel(world());
            if (!label) {
                if (m.pill) { m.node.textContent = ""; m.pill = m.dis = m.ro = null; }
                m.node.hidden = true;
                return;
            }
            m.node.hidden = false;
            if (!m.pill) {
                m.pill = el("span", "ap-pill", "");
                m.node.appendChild(m.pill);
                if (A.canControl(role)) {
                    m.dis = button(m.node, "Disengage all", disengageAll, { title: "Hands every train on autopilot back to manual (closes their regulators)" });
                } else {
                    m.ro = el("span", "ap-ro", "view only");
                    m.node.appendChild(m.ro);
                }
            }
            if (m.pill.textContent !== label) m.pill.textContent = label;
            var names = A.activeAutopilots(world()).map(function (a) { return trainName(a.id); }).join(", ");
            if (m.pill.title !== names) m.pill.title = names;
            if (m.dis) {
                var why = whyNot();
                m.dis.disabled = !!why;
                m.dis.title = why || "Hands every train on autopilot back to manual (closes their regulators)";
            }
        }
        function trainName(id) {
            var f = host.frameById ? host.frameById(id) : null;
            return f && host.frameTitle ? host.frameTitle(f) : String(id);
        }
        setInterval(refresh, 500);

        function send(args, label, done) {
            host.sendCommand("autopilot", args, {
                timeoutMs: 6000,
                onAck: function (ev) {
                    lastMsg = ev ? (ev.ok ? "" : " (" + (ev.msg || "refused") + ")") : "";
                    host.setHint(label + ": " + (ev ? (ev.ok ? "ok" : "refused") + (ev.msg ? " \u2014 " + ev.msg : "") : "no answer from the game"));
                    if (done) done(ev);
                    refresh();
                }
            });
        }
        function disengage(id) {
            send({ action: "disengage", id: id }, "Autopilot disengage");
        }
        function disengageAll() {
            var why = whyNot();
            if (why) { host.setHint(why); return; }
            send(A.buildDisengageAll().args, "Autopilot disengage all");
        }

        // ---- loco panel ----
        function addEnginePanel(parent, item) {
            if (!item || !item.id) return;
            var box = el("div", "autopilot");
            box.appendChild(el("div", "ap-title", "Cruise control"));
            var entry = badge(box, item.id);
            multiBar(box);
            parent.appendChild(box);
            if (!A.canControl(role)) return;   // view-only: status only
            var why = whyNot();
            var row = el("div", "ap-row");
            var lab = el("label", "ap-speed");
            lab.appendChild(el("span", null, "Target"));
            var input = el("input");
            input.type = "number";
            input.min = "2"; input.max = "45"; input.step = "1";
            input.value = String(storedMph(item.id));
            input.setAttribute("aria-label", "Target speed in mph");
            input.addEventListener("change", function () {
                var v = Math.max(2, Math.min(45, Math.round(Number(input.value) || storedMph(item.id))));
                input.value = String(v);
                storeMph(v, item.id);
            });
            lab.appendChild(input);
            lab.appendChild(el("span", null, "mph"));
            row.appendChild(lab);
            box.appendChild(row);
            var acts = el("div", "actions");
            var st = A.statusForWorld(world(), item.id, nowSec());
            button(acts, "Engage cruise", function () {
                var mph = Math.max(2, Math.min(45, Number(input.value) || storedMph(item.id)));
                storeMph(mph, item.id);
                var hp = A.isSteam(item) ? storedHold() : undefined;
                // XZX-45: with a route shown for this train, cruise lines its switches as it approaches and holds short
                var ro = dispatchOn() ? routeOf(item.id) : null, note = "";
                var co = curveOn() ? { curveSlowdown: storedCurve() } : null;   // XZX-48
                var b = ro ? A.buildCruise(item.id, A.mphToMs(mph), hp, { route: ro.route, cars: ro.cars, loco: item, lineAhead: ro.route.lineAhead !== false, curve: curveOn() }, co) : null;
                if (b && b.error) { note = " (route not sent: " + b.error + ")"; b = null; }
                if (!b) b = A.buildCruise(item.id, A.mphToMs(mph), hp, null, co);
                if (b.error) { host.setHint("Cruise: " + b.error); return; }
                send(b.args, "Cruise " + mph + " mph" + (b.route ? " on the route (" + b.switches + " switch" + (b.switches === 1 ? "" : "es") + ")" : "") + note);
            }, { cls: "primary", disabled: !!why || !item.loco,
                title: why || "Holds this speed with the regulator and brake. Set the reverser first; moving any lever yourself hands control back." });
            entry.dis = button(acts, "Disengage", function () { disengage(item.id); },
                { disabled: !!why || !st.active, title: why || "Closes the regulator and hands control back" });
            entry.why = why;
            box.appendChild(acts);
            if (why) box.appendChild(el("p", "note small", why));
        }

        // ---- route panel ----
        function routeExtras(panel, ctx) {
            var route = ctx && ctx.route;
            if (!route || !route.result || route.result.error) return;
            var box = el("div", "autopilot route-ap");
            box.appendChild(el("div", "ap-title", "Auto-stop"));
            var ti = ctx.trainInfo || null;
            var cars = ti && ti.consist ? ti.consist.cars.slice() : [];
            if (route.flip) cars.reverse();
            var loco = A.pickLoco(cars, ti && ti.consist ? ti.consist.lead : null);
            var rentry = badge(box, loco ? loco.id : null);
            multiBar(box);
            panel.appendChild(box);
            var warn = A.misalignedWarning(route.plan);
            // XZX-45: with "Line switches as the train approaches" the autopilot lines them itself
            var ahead = dispatchOn() && route.lineAhead !== false;
            if (warn && ahead) {
                box.appendChild(el("p", "route-note ap-info", route.plan.misaligned.length + " switch" + (route.plan.misaligned.length === 1 ? " is" : "es are") +
                    " lined against the route; the autopilot lines each one as the train approaches it (or holds short)."));
                warn = "";
            }
            if (warn) box.appendChild(el("p", "route-note missing ap-warn", warn));
            if (!A.canControl(role)) return;
            var why = whyNot();
            var mph = storedMph(loco ? loco.id : route.trainId);
            var acts = el("div", "actions");
            var st = A.statusForWorld(world(), loco ? loco.id : null, nowSec());
            var blocked = why || warn || (!loco ? "No locomotive in this train." : "") ||
                (route.result.reversed ? "The route starts by backing up; use Flip direction." : "");
            var b1 = button(acts, "Auto-stop at destination (" + mph + " mph)", function () {
                var built = A.buildAutoStop({ route: route, cars: cars, loco: loco, targetMs: A.mphToMs(storedMph(loco ? loco.id : route.trainId)),
                    holdPressure: A.isSteam(loco) ? storedHold() : undefined,
                    dispatch: dispatchOn(), lineAhead: route.lineAhead !== false,   // XZX-45
                    curve: curveOn(), curveSlowdown: curveOn() ? storedCurve() : undefined });   // XZX-48
                if (built.error) { host.setHint("Auto-stop: " + built.error); return; }
                send(built.args, "Auto-stop (" + A.fmtFeet(built.stopCm) + (built.switches ? ", " + built.switches + " switch" + (built.switches === 1 ? "" : "es") + " lined as it approaches" : "") + ")");
            }, { cls: "primary", disabled: !!blocked,
                title: blocked || "Drives to the destination at up to the cruise target speed and stops there. Set the reverser first; moving any lever yourself hands control back." });
            b1.id = "route-autostop";
            if (st.active) button(acts, "Disengage", function () { disengage(loco.id); });
            box.appendChild(acts);
            if (blocked && !warn) box.appendChild(el("p", "route-note", blocked));
            box.appendChild(el("p", "route-note", ahead
                ? "Top speed is the cruise target from the loco panel. Set the reverser, then engage; switches are lined as the train approaches."
                : "Top speed is the cruise target from the loco panel. Line the switches, set the reverser, then engage."));
        }

        // Ids of the train a frame belongs to: the frame itself plus every car coupled to it.
        function trainIds(id) {
            var ids = [];
            if (id == null || id === "") return ids;
            ids.push(id);
            var f = host.frameById ? host.frameById(id) : null;
            var c = f && host.consistOf ? host.consistOf(f) : null;
            ((c && c.cars) || []).forEach(function (car) { if (car && car.id != null) ids.push(car.id); });
            return ids;
        }

        // Clearing the route while auto-stop drives offers to disengage it, but only when the cleared route is the
        // auto-stop train's own route. Clearing (or replacing) another train's route leaves the auto-stop alone.
        // XZX-39: several trains can be on auto-stop at once; each cleared route only touches its own train.
        function onRouteClear(cleared) { onRoutesClear(cleared ? [cleared] : []); }
        // Clear all: asks once for every auto-stop that one of the cleared routes is driving.
        function onRoutesClear(list) {
            var hits = [], seen = {};
            (list || []).forEach(function (cleared) {
                if (!cleared || cleared.trainId == null) return;
                A.autoStopsForRoute(world(), trainIds(cleared.trainId), trainIds).forEach(function (ap) {
                    var k = String(ap.id).toUpperCase();
                    if (!seen[k]) { seen[k] = true; hits.push(ap); }
                });
            });
            if (!hits.length) return;
            if (!A.canControl(role) || !host.canCommand()) return;
            var msg = hits.length === 1
                ? "Auto-stop is driving " + (list.length > 1 ? trainName(hits[0].id) + " to its route's destination" : "to this route's destination") + ". Disengage it too? (Cancel keeps it driving.)"
                : "Auto-stop is driving " + hits.length + " of these trains (" + hits.map(function (a) { return trainName(a.id); }).join(", ") + "). Disengage them too? (Cancel keeps them driving.)";
            var ok = typeof window.confirm === "function" ? window.confirm(msg) : true;
            if (ok) hits.forEach(function (ap) { disengage(ap.id); });
        }
        // Short autopilot status for a route pill ("auto-stop 15 mph", "cruise 20 mph", "").
        function routeStatus(rt) {
            if (!rt || rt.trainId == null) return "";
            var e = A.entryFor(world(), trainIds(rt.trainId));
            if (!e || !e.active) return "";
            return (e.mode === "auto_stop" ? "auto-stop" : "cruise") + (e.target_ms != null ? " " + Math.round(A.msToMph(e.target_ms)) + " mph" : "") +
                (e.phase === "holding" || e.holding_for ? " \u00b7 holding" : "");   // XZX-45
        }

        return { addEnginePanel: addEnginePanel, routeExtras: routeExtras, onRouteClear: onRouteClear, onRoutesClear: onRoutesClear,
            routeStatus: routeStatus, disengageAll: disengageAll, refresh: refresh,
            role: function () { return role; } };
    }

    window.RailAutopilotUI = { create: create };
})();
