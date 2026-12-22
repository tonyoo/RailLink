// XZX-45: pure logic for approach-time switch lining and shared-track priority on the map (no DOM).
// Builds the route part of the autopilot engage / watch commands (switches and track pieces with their distance
// along the same polyline RRWorld drives on), and reads world.dispatch (reservations, holds, per-switch status).
// Used by route-ui.js / autopilot-ui.js (window.RailDispatch) and the Node tests.
(function (root) {
    "use strict";
    var BYTES_MAX = 15000;       // inbox lines are capped at 16 KB (bridge.js LINE_MAX)
    var MAX_POINTS = 480;

    function num(v) { var n = Number(v); return isFinite(n) ? n : null; }
    function up(id) { return id == null ? "" : String(id).toUpperCase(); }
    function dist2d(a, b) { return Math.sqrt((a.x - b.x) * (a.x - b.x) + (a.y - b.y) * (a.y - b.y)); }
    function A() { return root && root.RailAutopilot ? root.RailAutopilot : (typeof require === "function" ? require("./autopilot.js") : null); }

    // Profile distance (cm, 2-D) where each path segment starts and ends: { si: [a, b] }.
    function segRanges(profile) {
        var out = {}, pts = (profile && profile.points) || [];
        var prevEnd = 0;
        for (var i = 0; i < pts.length; i++) {
            var p = pts[i], si = p.seg;
            if (!out[si]) out[si] = [i === 0 ? 0 : prevEnd, p.d];
            out[si][1] = p.d;
            if (i + 1 >= pts.length || pts[i + 1].seg !== si) prevEnd = p.d;
        }
        return out;
    }
    function hash(str) {
        var h1 = 0x811c9dc5, h2 = 0x1234567;
        for (var i = 0; i < str.length; i++) {
            var c = str.charCodeAt(i);
            h1 = Math.imul(h1 ^ c, 16777619) >>> 0;
            h2 = Math.imul(h2 + c, 2654435761) >>> 0;
        }
        return h1.toString(36) + h2.toString(36);
    }

    // The route part of a command.
    //   o.route: route-ui route { result, plan, profile, dest }   o.cars: the train in route order (cars[0] = routed end)
    //   o.loco: the frame that drives (null for a watched manual train: the polyline then starts at cars[0])
    //   o.lineAhead: line switches as the train approaches (default true)   o.extraBytes: bytes the rest of the command adds
    // -> { args: {points, head_cm, train_cm, head_car, line_ahead, switches, pieces, sig}, chainCm, totalCm, bytes } or { error }
    // XZX-48: curve.js rows (window.RailCurve, or require in Node)
    function curveRows(segs, mapD) {
        var C = root && root.RailCurve ? root.RailCurve : (typeof require === "function" ? require("./curve.js") : null);
        return C ? C.rows(segs, mapD) : [];
    }
    function buildRoute(o) {
        var AP = A();
        var route = o.route, cars = o.cars || [], loco = o.loco || null;
        if (!route || !route.result || route.result.error) return { error: "trace a route first" };
        // XZX-50: a switch used twice on different legs (a loop back through it) is fine when RRWorld lines each pass
        // (it waits for the train to clear the first one) and for a watched manual train; not for an autopilot run
        // that does not line switches
        if (loco && o.lineAhead === false && route.plan && route.plan.conflicts && route.plan.conflicts.length) return { error: "the route uses a switch twice in different directions" };
        var prep = AP.travelPrep ? AP.travelPrep(route, cars) : { cars: cars, profile: route.profile, curve: route.curve };
        cars = prep.cars;
        var prof = prep.profile && prep.profile.points;
        if (!prof || prof.length < 2) return { error: "route profile not ready" };
        if (!cars.length) return { error: "train not in the current snapshot" };
        var li = 0;
        if (loco) {
            li = -1;
            for (var i = 0; i < cars.length; i++) if (cars[i] && cars[i].id === loco.id) { li = i; break; }
            if (li < 0) return { error: "the locomotive is not in the routed train" };
        }
        var chain = [];
        for (var j = li; j >= 0; j--) {
            var c = cars[j];
            if (!c || c.x == null || c.y == null) return { error: "a car of the train has no position" };
            chain.push({ x: Number(c.x), y: Number(c.y), z: num(c.z) || 0 });
        }
        var chainLen = AP.polyLength(chain);
        var trainPts = [];
        cars.forEach(function (c) { if (c && c.x != null && c.y != null) trainPts.push({ x: Number(c.x), y: Number(c.y) }); });
        var trainCm = AP.polyLength(trainPts);
        var rest = prof.map(function (p, k) { return { x: Number(p.x), y: Number(p.y), z: num(p.z) || 0, d: p.d, k: k }; });
        var ranges = segRanges(prep.profile);
        var segs = route.result.segments || [];
        var pathSw = route.result.switches || [];
        var planSw = (route.plan && route.plan.switches) || [];
        var lineAhead = o.lineAhead !== false;
        var curveSegs = o.curve !== false && prep.curve && prep.curve.segments ? prep.curve.segments : null;
        var maxPts = Math.max(10, (o.maxPoints || MAX_POINTS) - chain.length);
        var built = null;
        for (var tries = 0; tries < 12; tries++) {
            var fit = AP.fitPoints(rest, maxPts);
            var all = chain.concat(fit.points);
            // along (cm) of each kept profile point on the polyline RRWorld will use
            var kd = [], ka = [], acc = chainLen;
            var prev = chain[chain.length - 1];
            fit.points.forEach(function (p) { acc += dist2d(prev, p); prev = p; kd.push(p.d); ka.push(acc); });
            var mapD = function (d) {
                if (d <= kd[0]) return ka[0] - (kd[0] - d);
                if (d >= kd[kd.length - 1]) return ka[ka.length - 1] + (d - kd[kd.length - 1]);
                var lo = 0, hi = kd.length - 1;
                while (hi - lo > 1) { var mid = (lo + hi) >> 1; if (kd[mid] <= d) lo = mid; else hi = mid; }
                var span = kd[hi] - kd[lo];
                return ka[lo] + (span > 0 ? (ka[hi] - ka[lo]) * (d - kd[lo]) / span : 0);
            };
            var pieces = [], pIdx = {};
            segs.forEach(function (s, si) {
                var r = ranges[si];
                if (!r || s.id == null) return;
                var a = Math.round(mapD(r[0])), b = Math.round(mapD(r[1]));
                var key = up(s.id);
                if (pIdx[key] != null) {
                    var e = pieces[pIdx[key]];
                    e[1] = Math.min(e[1], a); e[2] = Math.max(e[2], b);
                } else { pIdx[key] = pieces.length; pieces.push([key, a, b]); }
            });
            // XZX-50: one row per pass over a switch, in route order, with the leg that pass needs (a loop can come
            // back through the same switch; RRWorld lines the later pass only once the train has cleared the first)
            var switches = [], planById = {};
            planSw.forEach(function (e) { if (!(e.id in planById)) planById[e.id] = e; });
            pathSw.forEach(function (ps) {
                var e = planById[ps.id];
                var r = e ? ranges[ps.segment] : null;
                if (!r) return;
                var req = ps.required != null ? ps.required : e.required;
                var row = [up(e.cmdId != null ? e.cmdId : e.id), req, Math.round(mapD(r[0])), Math.round(mapD(r[1]))];
                if (ps.fp && ps.fp.length >= 4) row.push(ps.fp.slice(0, 8).map(Math.round));
                switches.push(row);
            });
            var args = {
                points: all.map(function (p) { return [Math.round(p.x), Math.round(p.y), Math.round(p.z)]; }),
                head_cm: Math.round(chainLen), train_cm: Math.round(trainCm), head_car: up(cars[0].id),
                line_ahead: lineAhead, switches: switches, pieces: pieces,
                sig: hash(pieces.map(function (p) { return p[0]; }).join(",") + "|" + switches.map(function (s) { return s[0] + ":" + s[1]; }).join(","))
            };
            // XZX-48: the route's sharp curves [a_cm, b_cm, r_cm] along this polyline (o.curve false leaves them out)
            if (curveSegs) args.curve = curveRows(curveSegs, mapD);
            var bytes = JSON.stringify(args).length + (o.extraBytes || 200);
            var total = acc;
            built = { args: args, chainCm: chainLen, totalCm: total, bytes: bytes, simplifyCm: fit.tol, kept: fit.points.length };
            if (bytes <= BYTES_MAX) return built;
            maxPts = Math.max(10, Math.floor(maxPts * 0.7));
        }
        return { error: "the route is too long to send in one command (" + built.bytes + " bytes); route to a nearer destination" };
    }

    // Watch command for a train that is not on autopilot (cars in route order, cars[0] = routed end).
    function buildWatch(o) {
        var AP = A();
        var r = buildRoute({ route: o.route, cars: o.cars, loco: null, lineAhead: false, extraBytes: 120, curve: false });
        if (r.error) return r;
        var loco = AP.pickLoco(o.cars, o.lead || null);
        var args = r.args;
        args.action = "watch";
        args.id = up(loco ? loco.id : o.cars[0].id);
        delete args.line_ahead;
        return { args: args, bytes: r.bytes };
    }
    function buildLineAhead(locoId, enabled) {
        if (!locoId) return { error: "no locomotive" };
        if (typeof enabled !== "boolean") return { error: "enabled must be true or false" };
        return { args: { action: "line_ahead", id: String(locoId), enabled: enabled } };
    }

    // ---- world.dispatch --------------------------------------------------------------------------
    function block(world) { return world && world.dispatch && typeof world.dispatch === "object" ? world.dispatch : null; }
    function idSet(ids) {
        var want = {};
        (Array.isArray(ids) ? ids : [ids]).forEach(function (id) { if (up(id)) want[up(id)] = true; });
        return want;
    }
    // The dispatch entry (switch statuses, hold) of the train that ids belong to, or null.
    function trainEntry(world, ids) {
        var d = block(world);
        if (!d || !Array.isArray(d.trains)) return null;
        var want = idSet(ids);
        for (var i = 0; i < d.trains.length; i++) if (d.trains[i] && want[up(d.trains[i].id)]) return d.trains[i];
        return null;
    }
    function isWatched(world, id, sig) {
        var d = block(world);
        if (!d || !Array.isArray(d.watches)) return false;
        return d.watches.some(function (w) { return w && up(w.id) === up(id) && (sig == null || w.sig === sig); });
    }
    function watchedIds(world) {
        var d = block(world);
        return d && Array.isArray(d.watches) ? d.watches.map(function (w) { return up(w.id); }) : [];
    }
    // Per-switch status by switch id: { ID: { status, why, ahead_cm, occ } }. XZX-50: a switch the route uses twice
    // has one entry per pass; the first pass not yet behind the train is the one shown.
    function switchStatus(entry) {
        var out = {};
        ((entry && entry.switches) || []).forEach(function (s) {
            if (!s || s.id == null) return;
            var k = up(s.id), cur = out[k];
            if (!cur || cur.status === "passed") out[k] = s;
        });
        return out;
    }
    var STATUS_TEXT = { pending: "pending", lined: "lined", holding: "holding", passed: "passed", "on it": "train on it" };
    function statusText(s) {
        if (!s) return "";
        var t = STATUS_TEXT[s.status] || String(s.status || "");
        if (s.status === "holding" && s.why) t += " (" + s.why + ")";
        return t;
    }
    // Sections the train (ids) is part of: [{ id, pieces, holder, holder_manual, waiting, unheld, mine: "holder"|"waiting"|"unheld" }]
    function sectionsFor(world, ids) {
        var d = block(world);
        if (!d || !Array.isArray(d.sections)) return [];
        var want = idSet(ids), out = [];
        d.sections.forEach(function (s) {
            if (!s) return;
            var mine = want[up(s.holder)] ? "holder" : ((s.waiting || []).some(function (k) { return want[up(k)]; }) ? "waiting" :
                ((s.unheld || []).some(function (k) { return want[up(k)]; }) ? "unheld" : ""));
            if (mine) { var c = Object.assign({}, s); c.mine = mine; out.push(c); }
        });
        return out;
    }
    // Section lines for the route panel.
    function sectionLines(world, ids, nameOf) {
        nameOf = nameOf || function (id) { return String(id); };
        return sectionsFor(world, ids).map(function (s) {
            var n = (s.pieces || []).length, what = n + " shared track piece" + (n === 1 ? "" : "s");
            var holder = s.holder ? nameOf(s.holder) : "nobody";
            var waits = (s.waiting || []).map(nameOf), unheld = (s.unheld || []).map(nameOf);
            var text;
            if (s.mine === "holder") text = "Has the shared track (" + what + ")" + (waits.length ? "; " + waits.join(", ") + " holding short" : "");
            else if (s.mine === "waiting") text = "Holding short for " + holder + " (" + what + ")";
            else text = holder + " has the shared track (" + what + ")";
            if (unheld.length) text += "; " + unheld.join(", ") + " not on autopilot (can't be held)";
            return { text: text, cls: s.mine === "waiting" ? "wait" : (unheld.length || s.holder_manual ? "conflict" : "shared"), holder: s.holder, section: s };
        });
    }
    // Badge text for a held train ("Holding short for Loco 12", "Holding short of switch 3: occupied"), or "".
    function holdText(entry, nameOf) {
        if (!entry || !entry.active) return "";
        nameOf = nameOf || function (id) { return String(id); };
        if (entry.holding_for) return "Holding short for " + nameOf(entry.holding_for);
        if (entry.hold_reason) {
            var r = String(entry.hold_reason);
            if (/^holding short for /.test(r)) return "Holding short for " + nameOf(r.slice(18));
            return r.charAt(0).toUpperCase() + r.slice(1);
        }
        return "";
    }

    // Red warnings for routes of trains that are not on autopilot but share track with one that is.
    //   infos: [{ key, ids, name, auto (on autopilot with a route), result (path) }]   R: RailRoute
    // -> { routeKey: [text, ...] }
    function manualWarnings(infos, world, R) {
        var out = {}, d = block(world);
        function add(k, t) { (out[k] = out[k] || []).indexOf(t) < 0 && out[k].push(t); }
        infos.forEach(function (m) {
            if (m.auto || !m.result || m.result.error) return;
            infos.forEach(function (a) {
                if (!a.auto || a === m || !a.result || a.result.error) return;
                var ov = R.routeOverlap(m.result, a.result);
                if (!ov.shared.length && !ov.conflicts.length) return;
                var shared = {};
                ov.shared.forEach(function (id) { shared[up(id)] = true; });
                ov.conflicts.forEach(function (c) { shared[up(c.id)] = true; });
                var holderIsManual = false;
                if (d && Array.isArray(d.sections)) {
                    var mi = idSet(m.ids);
                    d.sections.forEach(function (s) {
                        if ((s.pieces || []).some(function (p) { return shared[up(p)]; }) && mi[up(s.holder)]) holderIsManual = true;
                    });
                }
                var t = holderIsManual
                    ? m.name + " has the shared track; it is not on autopilot and can't be held (" + a.name + " holds short)"
                    : a.name + " has the shared track; " + m.name + " is not on autopilot and can't be held";
                add(m.key, t);
                add(a.key, t);
            });
        });
        return out;
    }

    var api = {
        BYTES_MAX: BYTES_MAX, segRanges: segRanges, buildRoute: buildRoute, buildWatch: buildWatch, buildLineAhead: buildLineAhead,
        trainEntry: trainEntry, isWatched: isWatched, watchedIds: watchedIds, switchStatus: switchStatus, statusText: statusText,
        sectionsFor: sectionsFor, sectionLines: sectionLines, holdText: holdText, manualWarnings: manualWarnings, hash: hash
    };
    if (typeof module !== "undefined" && module.exports) module.exports = api;
    if (root) root.RailDispatch = api;
})(typeof window !== "undefined" ? window : null);
