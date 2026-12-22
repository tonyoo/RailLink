// XZX-36: pure logic for cruise control and auto-stop (no DOM). Used by autopilot-ui.js and the Node tests.
// Units: the map shows mph and feet; the command carries m/s (target_ms) and game centimetres (points, stop_cm),
// which is what RRWorld's autopilot.lua reads (VelocityMetersPerSecond, actor positions in cm).
(function (root) {
    "use strict";
    var MPH_PER_MS = 2.2369363;
    var CM_PER_FT = 30.48;
    var MAX_POINTS = 480;        // keeps the inbox line well under the 16 KB cap
    var SIMPLIFY_CM = 30;        // Douglas-Peucker tolerance for the route polyline

    function msToMph(ms) { return Number(ms) * MPH_PER_MS; }
    function mphToMs(mph) { return Number(mph) / MPH_PER_MS; }
    function num(v) { var n = Number(v); return isFinite(n) ? n : null; }

    function dist2d(a, b) { return Math.sqrt((a.x - b.x) * (a.x - b.x) + (a.y - b.y) * (a.y - b.y)); }
    function polyLength(pts) {
        var L = 0;
        for (var i = 1; i < pts.length; i++) L += dist2d(pts[i - 1], pts[i]);
        return L;
    }

    // Douglas-Peucker on x/y (z rides along). Iterative, keeps the first and last point.
    function simplify(pts, tol) {
        if (!pts || pts.length <= 2) return (pts || []).slice();
        var keep = new Uint8Array(pts.length);
        keep[0] = 1; keep[pts.length - 1] = 1;
        var stack = [[0, pts.length - 1]];
        while (stack.length) {
            var seg = stack.pop(), a = seg[0], b = seg[1];
            var A = pts[a], B = pts[b];
            var dx = B.x - A.x, dy = B.y - A.y, L2 = dx * dx + dy * dy;
            var best = -1, bi = -1;
            for (var i = a + 1; i < b; i++) {
                var P = pts[i], d;
                if (L2 === 0) d = dist2d(P, A);
                else {
                    var t = Math.max(0, Math.min(1, ((P.x - A.x) * dx + (P.y - A.y) * dy) / L2));
                    d = Math.sqrt(Math.pow(P.x - (A.x + dx * t), 2) + Math.pow(P.y - (A.y + dy * t), 2));
                }
                // keep grade changes too: a point whose height is off the straight line by > 20 cm stays
                var za = num(A.z) || 0, zb = num(B.z) || 0, zp = num(P.z) || 0;
                var tz = L2 === 0 ? 0 : Math.max(0, Math.min(1, ((P.x - A.x) * dx + (P.y - A.y) * dy) / L2));
                var dz = Math.abs(zp - (za + (zb - za) * tz));
                d = Math.max(d, dz * (SIMPLIFY_CM / 20));
                if (d > best) { best = d; bi = i; }
            }
            if (best > tol && bi > 0) { keep[bi] = 1; stack.push([a, bi]); stack.push([bi, b]); }
        }
        var out = [];
        for (var k = 0; k < pts.length; k++) if (keep[k]) out.push(pts[k]);
        return out;
    }

    // Simplify until the polyline fits in maxPoints (doubling the tolerance).
    function fitPoints(pts, maxPoints, tol) {
        tol = tol || SIMPLIFY_CM;
        var out = simplify(pts, tol);
        while (out.length > maxPoints && tol < 100000) { tol *= 2; out = simplify(pts, tol); }
        return { points: out, tol: tol };
    }

    function frameMass(f) {
        return (num(f && f.mass_kg) || 0) + (num(f && f.freight_mass_kg) || 0);
    }

    // The loco that drives the train: the consist's lead if it is a loco, else the first loco in it.
    function pickLoco(cars, lead) {
        if (lead && lead.loco) return lead;
        for (var i = 0; i < (cars || []).length; i++) if (cars[i] && cars[i].loco) return cars[i];
        return null;
    }

    // "N switches lined against route - line switches first", or "" when the route is clear.
    function misalignedWarning(plan) {
        var n = plan && plan.misaligned ? plan.misaligned.length : 0;
        if (!n) return "";
        return n + " switch" + (n === 1 ? "" : "es") + " lined against route \u2014 line switches first";
    }

    // Who may drive: the local browser, or a full-control share link. View-only links see the status only.
    function canControl(role) {
        return !!(role && (role.local || role.role === "full"));
    }

    // Cars and profile in the order the train will travel. A reversed (backing) route is stored from the
    // routed start heading backward; travel then leads with the other end, so cars are reversed and the
    // profile / curves are trimmed to that backing end. along then increases as the train backs up, and
    // stop_cm is the travel that puts the backing end on the flag.
    function travelPrep(route, cars) {
        var list = (cars || []).slice();
        var profile = route && route.profile;
        var curve = route && route.curve;
        var d0 = 0;
        if (route && route.result && route.result.reversed && list.length) {
            list.reverse();
            var pts = profile && profile.points;
            if (pts && pts.length >= 2 && list[0] && list[0].x != null && list[0].y != null) {
                var best = 0, bd = Infinity, i;
                for (i = 0; i < pts.length; i++) {
                    var dd = dist2d(pts[i], list[0]);
                    if (dd < bd) { bd = dd; best = i; }
                }
                if (best > pts.length - 2) best = Math.max(0, pts.length - 2);
                d0 = num(pts[best].d) || 0;
                var np = [];
                for (var j = best; j < pts.length; j++) {
                    var p = pts[j];
                    np.push({ d: (num(p.d) || 0) - d0, x: p.x, y: p.y, z: p.z, seg: p.seg, grade: p.grade });
                }
                profile = { points: np, length: np.length ? np[np.length - 1].d : 0 };
                if (curve && curve.segments) {
                    curve = {
                        segments: curve.segments.map(function (s) {
                            return { a: s.a - d0, b: s.b - d0, r: s.r };
                        }).filter(function (s) { return s.b > 0; }),
                        length: Math.max(0, (curve.length || 0) - d0)
                    };
                }
            }
        }
        return { cars: list, profile: profile, curve: curve, d0: d0 };
    }

    // Build the auto-stop command from route-ui's state.
    //   route: { result, plan, profile, flip }   cars: consist cars in route order (cars[0] = the routed start)
    //   loco: the frame that will drive          targetMs: m/s          tolCm: stop zone (default 300)
    // The polyline runs from the loco along its own train to the leading end of travel, then along the route.
    // The loco has to travel (total - chain) for that end to reach the destination: that is stop_cm.
    // A backing route is built from the backing end (travelPrep).
    // XZX-45: RailDispatch (dispatch.js) builds the route part with switches and track pieces; looked up when used
    // (dispatch.js itself uses this file).
    function Dsp() {
        if (root && root.RailDispatch) return root.RailDispatch;
        return typeof require === "function" ? require("./dispatch.js") : null;
    }
    //   o.dispatch: RRWorld has XZX-45 (features.dispatch): send the switches and pieces too
    //   o.lineAhead: the autopilot lines the switches as the train approaches (then misaligned switches are fine)
    function buildAutoStop(o) {
        var route = o.route, cars = o.cars || [], loco = o.loco;
        if (!route || !route.result || route.result.error) return { error: "trace a route first" };
        // Multi-leg (stop-and-reverse): drive the first leg now; later legs ride in args.legs.
        if (!o._leg && route.result.legs && route.result.legs.length > 1) {
            var first = route.result.legs[0];
            if (!first.profile || !first.profile.points) return { error: "route profile not ready" };
            o = { route: syntheticLegRoute(route, first, !!first.reversed), cars: cars, loco: loco,
                targetMs: o.targetMs, tolCm: o.tolCm, dispatch: o.dispatch, lineAhead: o.lineAhead,
                curve: o.curve, holdPressure: o.holdPressure, curveSlowdown: o.curveSlowdown,
                maxPoints: Math.max(40, Math.floor((o.maxPoints || MAX_POINTS) / route.result.legs.length)),
                _leg: true, _full: route };
            route = o.route;
        }
        var warn = misalignedWarning(route.plan);
        if (warn && !(o.dispatch && o.lineAhead !== false)) return { error: warn };
        // XZX-50: allowed when RRWorld lines each pass as the train approaches (it waits for the train to clear the first)
        if (!(o.dispatch && o.lineAhead !== false) && route.plan && route.plan.conflicts && route.plan.conflicts.length) return { error: "the route uses a switch twice in different directions" };
        var prep = travelPrep(route, cars);
        cars = prep.cars;
        var prof = prep.profile && prep.profile.points;
        if (!prof || prof.length < 2) return { error: "route profile not ready" };
        if (!loco || !loco.loco) return { error: "no locomotive in this train" };
        var li = -1;
        for (var i = 0; i < cars.length; i++) if (cars[i] && cars[i].id === loco.id) { li = i; break; }
        if (li < 0) return { error: "the locomotive is not in the routed train" };
        var chain = [];
        for (var j = li; j >= 0; j--) {
            var c = cars[j];
            if (c.x == null || c.y == null) return { error: "a car of the train has no position" };
            chain.push({ x: Number(c.x), y: Number(c.y), z: num(c.z) || 0 });
        }
        var rest = prof.map(function (p) { return { x: Number(p.x), y: Number(p.y), z: num(p.z) || 0 }; });
        var fit = fitPoints(rest, Math.max(10, (o.maxPoints || MAX_POINTS) - chain.length));
        var all = chain.concat(fit.points);
        var chainLen = polyLength(chain);
        var total = polyLength(all);
        var stop = total - chainLen;
        if (!(stop > 0)) return { error: "already at the destination" };
        var target = num(o.targetMs);
        if (target == null || target < 0.5) return { error: "set a target speed first" };
        var rb = null;
        if (o.dispatch && Dsp()) {
            rb = Dsp().buildRoute({ route: route, cars: o.cars, loco: loco, lineAhead: o.lineAhead !== false, extraBytes: 260, maxPoints: o.maxPoints,
                curve: o.curve !== false });
            if (rb.error) return { error: rb.error };
            chainLen = rb.chainCm;
            total = rb.totalCm;
            stop = total - chainLen;
            if (!(stop > 0)) return { error: "already at the destination" };
        }
        var trainKg = 0;
        cars.forEach(function (c) { trainKg += frameMass(c); });
        var locoKg = frameMass(loco);
        var tender = cars[li + 1] && cars[li + 1].is_tender ? cars[li + 1] : (cars[li - 1] && cars[li - 1].is_tender ? cars[li - 1] : null);
        if (tender) locoKg += frameMass(tender);
        var args = {
            action: "engage", id: loco.id, mode: "auto_stop", target_ms: Math.round(target * 100) / 100,
            points: all.map(function (p) { return [Math.round(p.x), Math.round(p.y), Math.round(p.z)]; }),
            stop_cm: Math.round(stop), tol_cm: Math.round(o.tolCm || 300),
        };
        if (trainKg > 0) args.train_mass_kg = Math.round(trainKg);
        if (locoKg > 0) args.loco_mass_kg = Math.round(locoKg);
        if (typeof o.holdPressure === "boolean") args.hold_pressure = o.holdPressure;   // XZX-44
        if (typeof o.curveSlowdown === "boolean") args.curve_slowdown = o.curveSlowdown;   // XZX-48
        if (!rb && o.curve !== false && prep.curve && prep.curve.segments && prep.curve.segments.length && Crv()) {
            // XZX-48 without dispatch.js: profile distance -> along this polyline, scaled (the fit keeps the length)
            var plen = prep.curve.length || prof[prof.length - 1].d || 1, k = (total - chainLen) / plen;
            args.curve = Crv().rows(prep.curve.segments, function (d) { return chainLen + d * k; });
            var tcm = 0;
            for (var q = 1; q < cars.length; q++) if (cars[q].x != null && cars[q - 1].x != null) tcm += Math.hypot(cars[q].x - cars[q - 1].x, cars[q].y - cars[q - 1].y);
            args.head_cm = Math.round(chainLen);
            args.train_cm = Math.round(tcm);
        }
        if (rb) {
            // XZX-45: the polyline and the route's switches / pieces from dispatch.js
            Object.keys(rb.args).forEach(function (k) { args[k] = rb.args[k]; });
            args.stop_cm = Math.round(stop);
        }
        var built = { args: args, chainCm: chainLen, stopCm: stop, simplifyCm: rb ? rb.simplifyCm : fit.tol, bytes: JSON.stringify(args).length,
            switches: rb ? rb.args.switches.length : 0 };
        if (o._full && o._full.result && o._full.result.legs && o._full.result.legs.length > 1) {
            var extra = buildFollowLegs({ route: o._full, cars: o.cars, loco: o.loco, targetMs: o.targetMs, tolCm: o.tolCm,
                dispatch: o.dispatch, lineAhead: o.lineAhead, curve: o.curve, holdPressure: o.holdPressure,
                curveSlowdown: o.curveSlowdown, maxPoints: o.maxPoints }, o._full.result.legs);
            if (extra.error) return extra;
            args.legs = extra.legs;
            args.leg = 1;
            args.legs_n = o._full.result.legs.length;
            built.bytes = JSON.stringify(args).length;
            built.legs = extra.legs.length + 1;
        }
        return built;
    }

    // Place the consist along a finished leg: leading end at the profile end, others back along the path.
    function pointFromEnd(pts, backCm) {
        if (!pts || !pts.length) return null;
        var left = Math.max(0, backCm || 0);
        for (var i = pts.length - 1; i > 0; i--) {
            var L = dist2d(pts[i], pts[i - 1]);
            if (L >= left) {
                var t = L > 0 ? left / L : 0;
                return { x: pts[i].x + (pts[i - 1].x - pts[i].x) * t, y: pts[i].y + (pts[i - 1].y - pts[i].y) * t,
                    z: (num(pts[i].z) || 0) + ((num(pts[i - 1].z) || 0) - (num(pts[i].z) || 0)) * t };
            }
            left -= L;
        }
        return { x: pts[0].x, y: pts[0].y, z: num(pts[0].z) || 0 };
    }
    function travelOrder(cars, reversed) {
        var list = (cars || []).slice();
        if (reversed) list.reverse();
        return list;
    }
    function predictCars(profile, cars) {
        var pts = profile && profile.points;
        var list = (cars || []).slice();
        if (!pts || pts.length < 2 || !list.length) return list;
        var acc = 0, out = [];
        for (var i = 0; i < list.length; i++) {
            if (i) acc += (list[i] && list[i - 1] && list[i].x != null && list[i - 1].x != null)
                ? dist2d(list[i], list[i - 1]) : 1500;
            var p = pointFromEnd(pts, acc);
            var c = {};
            Object.keys(list[i] || {}).forEach(function (k) { c[k] = list[i][k]; });
            if (p) { c.x = p.x; c.y = p.y; c.z = p.z; }
            out.push(c);
        }
        return out;
    }
    function planForLeg(route, leg) {
        var ids = {};
        ((leg && leg.switches) || []).forEach(function (sw) { ids[String(sw.id)] = true; });
        var src = (route.plan && route.plan.switches) || [];
        var switches = src.filter(function (s) { return ids[String(s.id)]; });
        if (!switches.length) {
            switches = ((leg && leg.switches) || []).map(function (sw) {
                return { id: sw.id, cmdId: sw.id, required: sw.required, aligned: true, unknown: false };
            });
        }
        var mis = switches.filter(function (s) { return s.aligned === false; });
        return { switches: switches, aligned: switches.length - mis.length, misaligned: mis,
            conflicts: (route.plan && route.plan.conflicts) || [], commands: [] };
    }
    function syntheticLegRoute(route, leg, reversed) {
        return {
            flip: route.flip, dest: route.dest, lineAhead: route.lineAhead,
            result: { length: leg.length, reversed: !!reversed, segments: leg.segments || [], switches: leg.switches || [],
                legs: null },
            plan: planForLeg(route, leg),
            profile: leg.profile, curve: leg.curve
        };
    }
    function buildFollowLegs(o, legs) {
        var cars = o.cars || [];
        var extra = [];
        var n = legs.length;
        var budget = Math.max(40, Math.floor((o.maxPoints || MAX_POINTS) / n));
        for (var i = 0; i < n; i++) {
            var travel = travelOrder(cars, !!legs[i].reversed);
            var placed = predictCars(legs[i].profile, travel);
            if (i === n - 1) break;
            if (!legs[i].reverseAfter) { cars = placed; continue; }
            var nextCars = placed.slice().reverse();
            var next = legs[i + 1];
            if (!next.profile || !next.profile.points || next.profile.points.length < 2) return { error: "route profile not ready" };
            var locoId = o.loco && o.loco.id;
            var loco = null;
            for (var k = 0; k < nextCars.length; k++) if (nextCars[k] && nextCars[k].id === locoId) { loco = nextCars[k]; break; }
            if (!loco) loco = o.loco;
            var built = buildAutoStop({
                route: syntheticLegRoute(o.route, next, false), cars: nextCars, loco: loco,
                targetMs: o.targetMs, tolCm: o.tolCm, dispatch: o.dispatch, lineAhead: o.lineAhead,
                curve: o.curve, holdPressure: o.holdPressure, curveSlowdown: o.curveSlowdown,
                maxPoints: budget, _leg: true
            });
            if (built.error) return { error: "leg " + (i + 2) + ": " + built.error };
            extra.push(built.args);
            cars = nextCars;
        }
        return { legs: extra };
    }

    // Clear the map route only after this run's auto-stop arrived at the final destination.
    function shouldClearRouteOnArrival(ap, route) {
        if (!route || !route.sawAutoStop || !route.dest) return false;
        if (!ap || ap.active) return false;
        if (ap.mode !== "auto_stop") return false;
        if (ap.phase !== "arrived") return false;
        if (ap.legs_n != null && ap.leg != null && Number(ap.leg) < Number(ap.legs_n)) return false;
        return true;
    }

    // XZX-45: withRoute = { route, cars, loco, lineAhead } sends the train's route along (cruise then lines the
    // switches as it approaches them and holds short for shared track; it does not stop at the end of the route).
    // XZX-48: opts.curveSlowdown (boolean) = slow for sharp curves on this run
    function buildCruise(locoId, targetMs, holdPressure, withRoute, opts) {
        var t = num(targetMs);
        if (!locoId) return { error: "no locomotive" };
        if (t == null || t < 0.5) return { error: "set a target speed first" };
        var args = { action: "engage", id: String(locoId), mode: "cruise", target_ms: Math.round(t * 100) / 100 };
        if (typeof holdPressure === "boolean") args.hold_pressure = holdPressure;   // XZX-44
        if (opts && typeof opts.curveSlowdown === "boolean") args.curve_slowdown = opts.curveSlowdown;   // XZX-48
        if (withRoute && Dsp()) {
            var cruiseRoute = withRoute.route;
            if (cruiseRoute && cruiseRoute.result && cruiseRoute.result.legs && cruiseRoute.result.legs.length > 1) {
                var leg0 = cruiseRoute.result.legs[0];
                cruiseRoute = syntheticLegRoute(cruiseRoute, leg0, !!leg0.reversed);
            }
            var rb = Dsp().buildRoute({ route: cruiseRoute, cars: withRoute.cars, loco: withRoute.loco, lineAhead: withRoute.lineAhead !== false, extraBytes: 200,
                curve: withRoute.curve !== false });   // XZX-48
            if (rb.error) return { error: rb.error };
            Object.keys(rb.args).forEach(function (k) { args[k] = rb.args[k]; });
            return { args: args, route: true, switches: rb.args.switches.length };
        }
        return { args: args };
    }

    // ---- XZX-44: boiler pressure and cutoff ----
    // A steam loco frame (world.json frames[]): it has a boiler with a max pressure (psi).
    function isSteam(frame) {
        var b = frame && frame.boiler;
        return !!(b && num(b.pressure_max) != null && num(b.pressure_max) > 0);
    }
    var CUT_STATES = {
        "saving steam": "notching back to save steam", "at floor": "at the shortest cutoff", recovering: "notching back out",
        holding: "", full: "", off: "hold off", "setter failed": "hold off (the reverser did not respond)",
        // XZX-44b: 80% baseline
        "holding 80%": "holding 80%", "setting 80%": "moving to 80%", "extra power": "extra power", "easing to 80%": "easing back to 80%"
    };
    // "Cutoff 62% · Boiler 128 psi (of 160) · notching back to save steam", or "" (no boiler / older RRWorld).
    // cutoff = the reverser position the autopilot holds (0..1 of full travel, either direction).
    function steamText(e) {
        if (!e || e.cutoff_state === "no boiler" || (e.cutoff == null && e.boiler_psi == null)) return "";
        var parts = [];
        if (num(e.cutoff) != null) parts.push("Cutoff " + Math.round(num(e.cutoff) * 100) + "%");
        if (num(e.boiler_psi) != null) {
            parts.push("Boiler " + Math.round(num(e.boiler_psi)) + " psi" + (num(e.boiler_max_psi) != null ? " (of " + Math.round(num(e.boiler_max_psi)) + ")" : ""));
        }
        var s = CUT_STATES[e.cutoff_state];
        if (s) parts.push(s);
        return parts.join(" · ");
    }
    // XZX-47: autofire line (firebox fed from the tender while nobody is aboard); "" when RRWorld sends nothing
    function fireText(e) {
        if (!e || !e.autofire_state) return "";
        var pct = num(e.firebox_pct) != null ? " (firebox " + Math.round(num(e.firebox_pct)) + "%)" : "";
        var t = num(e.tender_fuel);
        var w = e.autofire_water === "feeding water" ? " \u00b7 feeding water from tender" : (e.autofire_water === "tender water low" ? " \u00b7 tender water low" : "");
        switch (e.autofire_state) {
            case "firing from tender": return "Firing from tender" + pct + w;
            case "tender fuel low": return "Tender fuel low" + (t != null ? " (" + (Math.round(t * 10) / 10) + " left)" : "") + pct + w;
            case "setter failed": return "Autofire stopped: the game did not take the fuel" + pct;
            case "ok": return w ? ("Firebox ok" + pct + w) : "";
            default: return w ? w.replace(/^ \u00b7 /, "") : "";
        }
    }
    function fireLow(e) { return !!(e && (e.autofire_state === "tender fuel low" || e.autofire_state === "setter failed" || e.autofire_water === "tender water low")); }
    function steamLow(e) {
        return !!(e && num(e.boiler_pct) != null && num(e.boiler_pct) < 85);
    }
    function buildHoldPressure(locoId, enabled) {
        if (!locoId) return { error: "no locomotive" };
        if (typeof enabled !== "boolean") return { error: "enabled must be true or false" };
        return { args: { action: "hold_pressure", id: String(locoId), enabled: enabled } };
    }
    function holdLabel(on) { return "Hold pressure (cutoff): " + (on ? "ON" : "OFF"); }

    // ---- XZX-48: slow down for sharp curves ----
    function Crv() {
        if (root && root.RailCurve) return root.RailCurve;
        return typeof require === "function" ? require("./curve.js") : null;
    }
    function buildCurveSlowdown(locoId, enabled) {
        if (!locoId) return { error: "no locomotive" };
        if (typeof enabled !== "boolean") return { error: "enabled must be true or false" };
        return { args: { action: "curve_slowdown", id: String(locoId), enabled: enabled } };
    }
    function curveLabel(on) { return "Slow for sharp curves: " + (on ? "ON" : "OFF"); }
    // "Curve ahead: slowing to 16 mph" / "Curve limit 16 mph" while a curve holds the train under its target; else ""
    function curveText(ap) {
        if (!ap || !ap.active || num(ap.curve_limit_ms) == null) return "";
        var mph = Math.round(msToMph(num(ap.curve_limit_ms)));
        if (ap.curve_state === "slowing") return "Curve ahead: slowing to " + mph + " mph";
        if (ap.curve_state === "limit") return "Curve limit " + mph + " mph";
        return "";
    }
    // the curve_ahead command for a cruise with no route (curve.js buildAhead with this file's fitPoints)
    function buildCurveAhead(locoId, o) {
        if (!locoId) return { error: "no locomotive" };
        if (!Crv()) return { error: "curve.js missing" };
        var b = Crv().buildAhead({ graph: o.graph, stateOf: o.stateOf, loco: o.loco, cars: o.cars, reach: o.reach, fit: fitPoints, maxPoints: o.maxPoints });
        if (b.error) return b;
        var args = { action: "curve_ahead", id: String(locoId) };
        Object.keys(b.args).forEach(function (k) { args[k] = b.args[k]; });
        return { args: args, sig: b.sig, path: b.path, switches: b.switches, curves: b.args.curve.length, bytes: b.bytes };
    }

    function fmtFeet(cm) {
        var ft = Number(cm) / CM_PER_FT;
        if (!isFinite(ft)) return "";
        if (ft >= 5280 * 0.5) return (ft / 5280).toFixed(2) + " mi";
        return Math.round(ft).toLocaleString("en-US") + " ft";
    }

    // XZX-63: "Releasing brakes…" with the share released and the seconds left of the release grace time
    function releaseText(ap) {
        var t = "Releasing brakes\u2026";
        if (ap.brake_release_pct != null && isFinite(Number(ap.brake_release_pct))) t += " " + Math.round(Number(ap.brake_release_pct)) + "%";
        if (ap.brake_release_left_s != null && isFinite(Number(ap.brake_release_left_s))) t += " (up to " + Math.round(Number(ap.brake_release_left_s)) + " s left)";
        return t;
    }

    // Badge text for world.autopilot as it concerns one loco (or any loco when id is omitted).
    //   -> { active, text, cls } ; cls: "on" | "arrived" | "off" | "stopped"
    function statusFor(ap, id, nowSec, nameOf) {
        if (!ap || (!ap.active && !ap.phase)) return { active: false, text: "Autopilot off", cls: "off" };
        var want = id ? String(id).toUpperCase() : "";
        var mine = !id || !ap.id || String(ap.id).toUpperCase() === want ||
            (ap.helpers || []).some(function (h) { return h && String(h.id).toUpperCase() === want; });
        if (!mine) {
            if (ap.active) return { active: false, other: true, text: "Autopilot is driving another loco", cls: "off" };
            return { active: false, text: "Autopilot off", cls: "off" };
        }
        var mode = ap.mode === "auto_stop" ? "Auto-stop" : "Cruise";
        if (ap.active) {
            var parts = [mode];
            if (ap.target_ms != null) parts.push(Math.round(msToMph(ap.target_ms)) + " mph");
            if (ap.mode === "auto_stop" && ap.remaining_cm != null) parts.push(fmtFeet(Math.max(0, ap.remaining_cm)) + " to go");
            if (ap.legs_n > 1 && ap.leg != null) parts.push("leg " + ap.leg + " of " + ap.legs_n);
            if (ap.loco_count > 1) parts.push(ap.loco_count + " locos");   // XZX-37: MU train driven as one
            // XZX-45: a held train says why ("Holding short for Loco 12")
            var held = (ap.phase === "holding" || ap.holding_for || ap.hold_reason) && Dsp() ? Dsp().holdText(ap, nameOf) : "";
            var curve = held ? "" : curveText(ap);   // XZX-48
            // XZX-63: air brakes still bleeding off after the autopilot released them
            var rel = !held && ap.phase === "releasing brakes" ? releaseText(ap) : "";
            var revPhase = ap.phase === "reversing" ? ("reversing at waypoint" + (ap.leg != null ? " (leg " + ap.leg + ")" : "")) : "";
            parts.push(held || curve || rel || revPhase || ap.phase || "");
            return { active: true, text: parts.filter(Boolean).join(" \u00b7 "), cls: ap.phase === "slip" ? "slip" : (held ? "hold" : (curve ? "curve" : "on")),
                holding: !!held, curve: !!curve };
        }
        var ago = nowSec && ap.ended ? nowSec - ap.ended : 0;
        var reason = ap.reason ? " \u2014 " + ap.reason : "";
        if (ap.phase === "arrived") return { active: false, text: mode + " arrived" + reason, cls: "arrived", ago: ago };
        return { active: false, text: mode + " off" + reason, cls: /override|map/.test(ap.reason || "") ? "off" : "stopped", ago: ago };
    }

    // XZX-36 fix: does the cleared route belong to the train the auto-stop is driving?
    //   ap: world.autopilot        routeIds: the cleared route's train (route.trainId + its consist ids)
    //   apIds: the auto-stop train (ap.id + ap.helpers ids + the lead's current consist ids)
    // Same train when the two id sets share any frame. Without a route (or an empty one) the answer is no.
    function up(id) { return id == null ? "" : String(id).toUpperCase(); }
    function routeIsAutoStopTrain(ap, routeIds, apIds) {
        if (!ap || !ap.active || ap.mode !== "auto_stop" || ap.id == null) return false;
        var mine = {};
        [ap.id].concat((ap.helpers || []).map(function (h) { return h && h.id; }), apIds || []).forEach(function (id) {
            if (up(id)) mine[up(id)] = true;
        });
        return (routeIds || []).some(function (id) { return !!mine[up(id)]; });
    }

    // ---- XZX-39: several trains on autopilot at once ----
    // world.autopilots: [{ id, active, mode, phase, helpers, ... }] (one per train, active ones plus recent ends).
    // Older RRWorld builds only have world.autopilot (one block); it is used as a one-entry list then.
    function autopilotList(world) {
        if (!world) return [];
        if (Array.isArray(world.autopilots)) return world.autopilots.filter(function (a) { return a && a.id != null; });
        var ap = world.autopilot;
        return ap && ap.id != null && (ap.active || ap.phase) ? [ap] : [];
    }
    function activeAutopilots(world) {
        return autopilotList(world).filter(function (a) { return !!a.active; });
    }
    function entryHas(ap, want) {
        if (!ap) return false;
        if (want[up(ap.id)]) return true;
        return (ap.helpers || []).some(function (h) { return h && !!want[up(h.id)]; });
    }
    // The autopilot entry of the train a loco (or any of ids) belongs to: its active one first, else the latest end.
    function entryFor(world, ids) {
        var want = {};
        (Array.isArray(ids) ? ids : [ids]).forEach(function (id) { if (up(id)) want[up(id)] = true; });
        if (!Object.keys(want).length) return null;
        var list = autopilotList(world), ended = null;
        for (var i = 0; i < list.length; i++) {
            if (!entryHas(list[i], want)) continue;
            if (list[i].active) return list[i];
            if (!ended || Number(list[i].ended || 0) > Number(ended.ended || 0)) ended = list[i];
        }
        return ended;
    }
    // Badge for one loco when several trains may be on autopilot: only that train's own autopilot counts.
    function statusForWorld(world, ids, nowSec, nameOf) {
        var e = entryFor(world, ids);
        var n = activeAutopilots(world).length;
        if (!e) return { active: false, text: "Autopilot off", cls: "off", others: n };
        var st = statusFor(e, null, nowSec, nameOf);
        st.entry = e;
        st.others = n - (e.active ? 1 : 0);
        return st;
    }
    // Active auto-stops whose train is the cleared route's train. apIdsOf(id) -> the lead's current consist ids.
    function autoStopsForRoute(world, routeIds, apIdsOf) {
        return activeAutopilots(world).filter(function (ap) {
            return routeIsAutoStopTrain(ap, routeIds, apIdsOf ? apIdsOf(ap.id) : []);
        });
    }
    function buildDisengageAll() { return { args: { action: "disengage", all: true } }; }
    // "Active autopilots (3)" pill text, or "" when fewer than two trains are on autopilot.
    function multiLabel(world) {
        var n = activeAutopilots(world).length;
        return n >= 2 ? "Active autopilots (" + n + ")" : "";
    }

    var api = {
        autopilotList: autopilotList, activeAutopilots: activeAutopilots, entryFor: entryFor, statusForWorld: statusForWorld,
        autoStopsForRoute: autoStopsForRoute, buildDisengageAll: buildDisengageAll, multiLabel: multiLabel,
        routeIsAutoStopTrain: routeIsAutoStopTrain,
        MPH_PER_MS: MPH_PER_MS, MAX_POINTS: MAX_POINTS, SIMPLIFY_CM: SIMPLIFY_CM,
        msToMph: msToMph, mphToMs: mphToMs, simplify: simplify, fitPoints: fitPoints, polyLength: polyLength,
        pickLoco: pickLoco, misalignedWarning: misalignedWarning, canControl: canControl,
        travelPrep: travelPrep, predictCars: predictCars, shouldClearRouteOnArrival: shouldClearRouteOnArrival,
        buildAutoStop: buildAutoStop, buildCruise: buildCruise, statusFor: statusFor, fmtFeet: fmtFeet,
        isSteam: isSteam, steamText: steamText, steamLow: steamLow, fireText: fireText, fireLow: fireLow, buildHoldPressure: buildHoldPressure, holdLabel: holdLabel,
        buildCurveSlowdown: buildCurveSlowdown, curveLabel: curveLabel, curveText: curveText, buildCurveAhead: buildCurveAhead   // XZX-48
    };
    if (typeof module !== "undefined" && module.exports) module.exports = api;
    if (root) root.RailAutopilot = api;
})(typeof window !== "undefined" ? window : null);
