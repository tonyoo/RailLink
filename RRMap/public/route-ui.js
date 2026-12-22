// Route panel (XZX-35): switch-path lining (CTC style) and the grade profile of the path.
// The maths lives in route.js (window.RailRoute); this file is the browser UI. map.js creates it with
// RailRouteUI.create(host) and calls drawPath / drawMarks / click / addTrainButton; everything else stays here.
(function () {
    "use strict";
    var R = window.RailRoute;
    var SVGNS = "http://www.w3.org/2000/svg";
    var BAND_COLOR = { gentle: "#5fe07a", moderate: "#f0b43c", steep: "#ff5a4a" };
    var ROUTE_COLOR = "#3fc1ff";
    // XZX-39: one colour per active route (blue, orange, purple, teal, rose)
    var PALETTE = ["#3fc1ff", "#ff9f40", "#b58cff", "#2ed3b7", "#ff6b9a"];
    var EXCEED_COLOR = "#ff3b6b";
    var CURVE_COLOR = "#ffd23f";      // XZX-48: sharp curves the autopilot slows for (dashed)
    var LEG_NAMES = {
        right: ["Through", "Diverging right"],
        left: ["Diverging left", "Through"],
        threeway: ["Left", "Through", "Right"]
    };

    function el(tag, cls, text) {
        var n = document.createElement(tag);
        if (cls) n.className = cls;
        if (text != null) n.textContent = text;
        return n;
    }
    function svg(tag, attrs) {
        var n = document.createElementNS(SVGNS, tag);
        Object.keys(attrs || {}).forEach(function (k) { n.setAttribute(k, attrs[k]); });
        return n;
    }
    function fmtPct(v) {
        if (v == null || !isFinite(v)) return "";
        var s = (Math.round(v * 10) / 10).toFixed(1);
        if (parseFloat(s) === 0) s = "0.0";
        return (parseFloat(s) > 0 ? "+" : "") + s + "%";
    }
    function switchKind(cls) {
        var c = String(cls || "").toLowerCase();
        if (/3way|threeway/.test(c)) return "threeway";
        if (/left/.test(c)) return "left";
        return "right";
    }
    function legName(cls, state) {
        var names = LEG_NAMES[switchKind(cls)];
        return state == null ? "unknown" : (names[state] || ("state " + state));
    }

    function create(host) {
        if (!R) return null;
        var bar = document.getElementById("bar");
        var graphCache = { src: null, graph: null };
        var mode = null;          // null | "train" | "dest"
        var route = null;         // the focused route: { key, color, trainId, flip, dest: { x, y, label }, result, plan, profile, at, lining }
        var routes = [];          // XZX-39: every active route, at most one per train (route is one of these)
        var seq = 0;
        var shown = true;         // XZX-39: "Hide" folds the panel away; the routes stay on the map
        var role = { local: true, role: "full" };
        var lastWorld = null;
        var hoverIdx = -1;

        fetch("/api/me", { cache: "no-store" }).then(function (r) { return r.ok ? r.json() : null; }).then(function (doc) {
            if (doc) role = { local: !!doc.local, role: doc.role || (doc.local ? "full" : "view") };
            render();
        }).catch(function () {});

        // ---- top bar button + panel ----
        var btn = el("button", null, "Route");
        btn.type = "button";
        btn.id = "route-open";
        btn.setAttribute("aria-pressed", "false");
        btn.title = "Trace a route for a train, line its switches and see the grade profile";
        var spacer = bar && bar.querySelector(".spacer");
        if (bar) {
            var after = document.getElementById("teleport");
            if (after && after.parentNode === bar) bar.insertBefore(btn, after.nextSibling);
            else bar.insertBefore(btn, spacer ? spacer.nextSibling : null);
        }
        var panel = el("aside", null);
        panel.id = "route-panel";
        panel.hidden = true;
        document.body.appendChild(panel);

        btn.addEventListener("click", function () {
            if (mode) { cancelPick(); return; }
            var sel = host.getSelection && host.getSelection();
            if (sel && (sel.kind === "engine" || sel.kind === "car")) {
                var mine = routeFor(sel.id);
                if (mine && mine !== route) { focus(mine); return; }
                if (!mine) { startFor(sel.id); return; }
            }
            if (routes.length && !shown) { shown = true; render(); return; }
            setMode("train");
        });
        document.addEventListener("keydown", function (ev) {
            if (ev.key === "Escape" && mode) cancelPick();
        });

        function setMode(m) {
            mode = m;
            document.body.classList.toggle("route-picking", !!m);
            if (m === "train") host.setHint("Route: click a locomotive or car to route from (Esc cancels).");
            if (m === "dest") host.setHint("Route: click a track, switch or industry to route to (Esc cancels).");
            if (m === "via") host.setHint("Route: click a track to add a waypoint (Esc cancels).");
            render();
            host.redraw();
        }
        // ---- XZX-39: several routes, one per train ----
        function trainIdsOf(frameId) {
            var ids = {};
            if (frameId == null) return ids;
            ids[String(frameId)] = true;
            var f = host.frameById(frameId);
            var c = f && host.consistOf ? host.consistOf(f) : null;
            ((c && c.cars) || []).forEach(function (car) { if (car && car.id != null) ids[String(car.id)] = true; });
            return ids;
        }
        // The active route of the train frameId belongs to (its loco, tender or any car), or null.
        function routeFor(frameId) {
            if (frameId == null) return null;
            var mine = trainIdsOf(frameId);
            for (var i = 0; i < routes.length; i++) {
                if (mine[String(routes[i].trainId)]) return routes[i];
            }
            return null;
        }
        function nextColor() {
            var used = {};
            routes.forEach(function (r) { used[r.color] = true; });
            for (var i = 0; i < PALETTE.length; i++) if (!used[PALETTE[i]]) return PALETTE[i];
            return PALETTE[routes.length % PALETTE.length];
        }
        function trainLabel(rt) {
            var f = rt ? host.frameById(rt.trainId) : null;
            return f ? host.frameTitle(f) : "train not found";
        }
        function focus(rt) {
            if (!rt || routes.indexOf(rt) < 0) return;
            route = rt;
            hoverIdx = -1;
            shown = true;
            render();
            host.redraw();
        }
        function removeRoute(rt) {
            if (rt && rt.watchId) unwatch(rt);   // XZX-45: the game stops tracking this manual train
            var i = routes.indexOf(rt);
            if (i >= 0) routes.splice(i, 1);
            if (route === rt) route = routes.length ? routes[routes.length - 1] : null;
        }
        // Clear the focused route (only that train's; the others stay).
        function clear() {
            var had = route;
            if (had) removeRoute(had);
            hoverIdx = -1;
            setMode(null);
            host.setHint(had ? "Route cleared for " + trainLabel(had) + "." + (routes.length ? " " + routes.length + " other route" + (routes.length === 1 ? "" : "s") + " still shown." : "") : "Route cleared.");
            // XZX-36: offer to stop an auto-stop, only that train's (a route without a destination never drove anything)
            if (had && had.dest && host.onRouteClear) host.onRouteClear(had);
        }
        function clearAll() {
            var had = routes.slice();
            routes = [];
            route = null;
            hoverIdx = -1;
            setMode(null);
            host.setHint("All routes cleared.");
            var withDest = had.filter(function (r) { return !!r.dest; });
            if (!withDest.length) return;
            if (host.onRoutesClear) host.onRoutesClear(withDest);   // asks once for all the trains it would stop
            else if (host.onRouteClear) withDest.forEach(function (r) { host.onRouteClear(r); });
        }
        // Esc / the Route button while picking: drop a route that never got a destination, else stop picking.
        function cancelPick() {
            if (route && !route.dest) { removeRoute(route); host.setHint("Route cancelled."); }
            setMode(null);
        }
        // A new route for this train: replaces the train's own route (same colour), keeps every other train's.
        function startFor(frameId) {
            var old = routeFor(frameId);
            var rt = { key: ++seq, color: old ? old.color : nextColor(), trainId: frameId, flip: false, dest: null, result: null, lining: null,
                waypoints: [], sawAutoStop: false, createdAt: Date.now() };
            if (old) routes[routes.indexOf(old)] = rt;
            else routes.push(rt);
            route = rt;
            shown = true;
            setMode("dest");
        }

        function graph() {
            var t = host.getTracks();
            if (!t || !t.tracks) return null;
            if (graphCache.src !== t) graphCache = { src: t, graph: R.buildGraph(t) };
            return graphCache.graph;
        }
        function switchIndex() {
            var w = host.getWorld();
            var states = {}, ids = {};
            ((w && w.switches) || []).forEach(function (s) {
                var key = String(s.spline_id != null ? s.spline_id : s.id);
                states[key] = s.state == null ? null : Number(s.state);
                ids[key] = s.id;
            });
            return {
                stateOf: function (id) { return Object.prototype.hasOwnProperty.call(states, id) ? states[id] : null; },
                idFor: function (id) { return ids[id] != null ? ids[id] : id; }
            };
        }
        function trainInfo(rt) {
            var route = rt || null;
            if (!route) return null;
            var f = host.frameById(route.trainId);
            if (!f) return null;
            var c = host.consistOf(f);
            var cars = c.cars.slice();
            if (route.flip) cars.reverse();
            var front = cars[0], next = cars[1];
            var hx = 0, hy = 0;
            if (front && next && front.x != null && next.x != null) { hx = front.x - next.x; hy = front.y - next.y; }
            else if (front && front.yaw != null && isFinite(Number(front.yaw))) {
                var a = Number(front.yaw) * Math.PI / 180;
                hx = Math.cos(a) * (route.flip ? -1 : 1); hy = Math.sin(a) * (route.flip ? -1 : 1);
            }
            var tr = host.summarizeTraction ? host.summarizeTraction(c.cars) : null;
            var maxGrade = tr && tr.maxGrade != null && isFinite(tr.maxGrade) ? Math.max(0, tr.maxGrade) : null;
            return { consist: c, front: front, hx: hx, hy: hy, maxGrade: maxGrade, traction: tr, cars: c.cars.length };
        }

        // Recompute the path (train position changes) and the lining plan (switch states change).
        function compute(force) { computeRoute(route, force); }
        function computeRoute(route, force) {
            if (!route || !route.dest) return;
            var g = graph();
            if (!g) { route.result = { error: "waiting for track data" }; return; }
            var ti = trainInfo(route);
            if (!ti || !ti.front || ti.front.x == null) { route.result = { error: "train not in the current snapshot" }; return; }
            var moved = !route.at || Math.hypot(ti.front.x - route.at.x, ti.front.y - route.at.y) > 500;
            var sw = switchIndex();
            if (force || moved || !route.result || route.graph !== g) {
                var dest = route.dest.spot && route.graph === g ? route.dest.spot : { x: route.dest.x, y: route.dest.y };
                var carsOrd = ti.consist && ti.consist.cars ? ti.consist.cars : [];
                if (route.flip) carsOrd = carsOrd.slice().reverse();
                var trainCm = 0;
                for (var ci = 1; ci < carsOrd.length; ci++) {
                    if (carsOrd[ci] && carsOrd[ci - 1] && carsOrd[ci].x != null && carsOrd[ci - 1].x != null) {
                        trainCm += Math.hypot(carsOrd[ci].x - carsOrd[ci - 1].x, carsOrd[ci].y - carsOrd[ci - 1].y);
                    }
                }
                var vias = (route.waypoints || []).map(function (w) {
                    return { x: w.x, y: w.y, reverse: !!w.reverse, spot: w.spot && route.graph === g ? w.spot : null,
                        label: w.label, snapCm: w.snapCm };
                });
                var res = R.routeVia(g, { x: ti.front.x, y: ti.front.y, hx: ti.hx, hy: ti.hy }, dest,
                    { stateOf: sw.stateOf, allowReverse: true, trainCm: trainCm, maxSnap: 3000, maxDestSnap: route.dest.snapCm || 20000,
                      waypoints: vias });
                route.result = res;
                route.graph = g;
                route.at = { x: ti.front.x, y: ti.front.y };
                if (!res.error && res.dest) route.dest.spot = res.dest;
                if (!res.error && res.waypoints) {
                    res.waypoints.forEach(function (w, i) { if (route.waypoints[i]) route.waypoints[i].spot = w.spot; });
                }
                route.profile = res.error ? null : R.gradeProfile(g, res, { trainMax: ti.maxGrade });
                // XZX-48: sharp curves on the path (same sample distances as the profile); sent with the engage
                route.curve = res.error || !window.RailCurve ? null : window.RailCurve.profile(g, res);
                if (!res.error && res.legs) {
                    res.legs.forEach(function (leg) {
                        leg.profile = R.gradeProfile(g, leg, { trainMax: ti.maxGrade });
                        leg.curve = window.RailCurve ? window.RailCurve.profile(g, leg) : null;
                    });
                }
            } else if (route.profile) {
                route.profile.exceed = R.exceedRanges(route.profile.points, ti.maxGrade);
            }
            route.train = ti;
            route.plan = route.result && !route.result.error ? R.switchPlan(route.result, sw.stateOf, sw.idFor) : null;
        }

        function tick() {
            var w = host.getWorld();
            if (w === lastWorld) return;
            lastWorld = w;
            if (!routes.length) return;
            routes.forEach(function (rt) { computeRoute(rt, false); });
            clearArrivedRoutes(w);
            if (!route || !shown) { host.redraw(); return; }
            // XZX-36: do not rebuild the panel under a field being typed in
            var a = document.activeElement;
            if (!(a && a.tagName === "INPUT" && panel.contains(a))) render();
            host.redraw();
        }
        setInterval(tick, 500);

        // ---- map clicks while picking ----
        function click(sx, sy) {
            if (!mode) return false;
            var hit = host.hitAt(sx, sy);
            var hits = hit ? (hit.many || [hit]) : [];
            if (mode === "train") {
                var fr = hits.filter(function (h) { return h.kind === "engine" || h.kind === "car"; })[0];
                if (!fr) { host.setHint("Route: click a locomotive or car first (Esc cancels)."); return true; }
                startFor(fr.item.id);
                return true;
            }
            var spot = host.screenToWorld(sx, sy);
            var edge = host.screenToWorld(sx + 25, sy);
            var snapCm = Math.max(300, Math.hypot(edge.x - spot.x, edge.y - spot.y));
            var label = "Track";
            var target = hits.filter(function (h) { return h.kind === "industry" || h.kind === "facility" || h.kind === "switch"; })[0];
            if (target && target.item && target.item.x != null) {
                spot = { x: target.item.x, y: target.item.y };
                label = host.hitLabel ? host.hitLabel(target) : (target.kind === "switch" ? "Switch" : "Industry");
                snapCm = target.kind === "switch" ? 500 : 20000;
            }
            if (mode === "via") {
                addWaypointAt(spot, label, snapCm);
                return true;
            }
            setDest(spot, label, snapCm);
            return true;
        }
        function addWaypointAt(spot, label, snapCm) {
            if (!route || !route.dest) return false;
            var g = graph();
            if (!g) { host.setHint("Route: waiting for track data."); return false; }
            var sw = switchIndex();
            var ds = R.snap(g, spot.x, spot.y, { maxDist: snapCm, stateOf: sw.stateOf });
            if (!ds) { host.setHint("Route: no track there. Click on or near a track."); return false; }
            if (!route.waypoints) route.waypoints = [];
            route.waypoints.push({ x: spot.x, y: spot.y, label: label || "Track", spot: ds, snapCm: snapCm, reverse: false });
            route.lining = null;
            compute(true);
            mode = null;
            document.body.classList.remove("route-picking");
            var r = route.result;
            host.setHint(r && !r.error
                ? "Waypoint " + route.waypoints.length + " added. Route: " + R.fmtDist(r.length) + "."
                : "Waypoint added, but " + (r ? r.error : "the route failed") + ".");
            render();
            host.redraw();
            return true;
        }
        function removeWaypoint(i) {
            if (!route || !route.waypoints || !route.waypoints[i]) return;
            route.waypoints.splice(i, 1);
            route.lining = null;
            compute(true);
            render();
            host.redraw();
        }
        function moveWaypoint(i, dir) {
            if (!route || !route.waypoints) return;
            var j = i + dir;
            if (j < 0 || j >= route.waypoints.length) return;
            var tmp = route.waypoints[i];
            route.waypoints[i] = route.waypoints[j];
            route.waypoints[j] = tmp;
            route.lining = null;
            compute(true);
            render();
            host.redraw();
        }
        function toggleReverse(i) {
            if (!route || !route.waypoints || !route.waypoints[i]) return;
            route.waypoints[i].reverse = !route.waypoints[i].reverse;
            route.lining = null;
            compute(true);
            render();
            host.redraw();
        }
        // Auto-stop reached the final destination: drop that train's route from the list and the map.
        // Intermediate reverse legs, holds, overrides, and a leftover "arrived" from an earlier run do not count.
        function clearArrivedRoutes(w) {
            if (!Ap()) return;
            var gone = [];
            routes.forEach(function (rt) {
                if (!rt.dest) return;
                var e = Ap().entryFor(w, idsArr(rt.trainId));
                if (e && e.active && e.mode === "auto_stop") rt.sawAutoStop = true;
                if (Ap().shouldClearRouteOnArrival && Ap().shouldClearRouteOnArrival(e, rt)) gone.push(rt);
            });
            gone.forEach(function (rt) {
                var name = trainLabel(rt);
                removeRoute(rt);
                host.setHint("Route cleared: " + name + " arrived at the destination.");
            });
            if (gone.length) { hoverIdx = -1; render(); host.redraw(); }
        }
        // Destination at a world spot (snapped to the nearest track within snapCm).
        function setDest(spot, label, snapCm) {
            if (!route) return false;
            var g = graph();
            if (!g) { host.setHint("Route: waiting for track data."); return false; }
            var sw = switchIndex();
            var ds = R.snap(g, spot.x, spot.y, { maxDist: snapCm, stateOf: sw.stateOf });
            if (!ds) { host.setHint("Route: no track there. Click on or near a track."); return false; }
            route.dest = { x: spot.x, y: spot.y, label: label, spot: ds, snapCm: snapCm };
            route.graph = g;
            route.result = null;
            route.lining = null;
            compute(true);
            mode = null;
            document.body.classList.remove("route-picking");
            var r = route.result;
            host.setHint(r && !r.error ? "Route: " + R.fmtDist(r.length) + ", " + (route.plan ? route.plan.misaligned.length : 0) + " switch(es) lined against it." : "Route: " + (r ? r.error : "failed") + ".");
            render();
            host.redraw();
            return true;
        }

        // ---- lining ----
        // ---- XZX-45: approach-time lining and shared-track priority (world.dispatch, dispatch.js) ----
        function Dsp() { return window.RailDispatch || null; }
        function Ap() { return window.RailAutopilot || null; }
        function idsArr(frameId) { return Object.keys(trainIdsOf(frameId)); }
        function dispatchOn() { var f = host.features ? host.features() : {}; return !!(f && f.dispatch === true && Dsp()); }
        function nameOf(id) {
            var f = host.frameById(id);
            if (!f) { for (var i = 0; i < routes.length; i++) if (trainIdsOf(routes[i].trainId)[String(id)]) { f = host.frameById(routes[i].trainId); break; } }
            return f ? host.frameTitle(f) : String(id);
        }
        // The train's active autopilot entry (world.autopilot), or null.
        function apActive(rt) {
            if (!rt || !Ap()) return null;
            var e = Ap().entryFor(host.getWorld(), idsArr(rt.trainId));
            return e && e.active ? e : null;
        }
        // ... only when it drives this route (auto-stop, or cruise with a route): the one that lines as it approaches
        function apRouted(rt) { var e = apActive(rt); return e && e.has_route ? e : null; }
        function dEntry(rt) { return rt && Dsp() ? Dsp().trainEntry(host.getWorld(), idsArr(rt.trainId)) : null; }
        function routeOfId(id) {
            for (var i = 0; i < routes.length; i++) if (trainIdsOf(routes[i].trainId)[String(id)]) return routes[i];
            var up = String(id).toUpperCase();
            for (var j = 0; j < routes.length; j++) if (idsArr(routes[j].trainId).some(function (k) { return k.toUpperCase() === up; })) return routes[j];
            return null;
        }
        function canSendDispatch() { return dispatchOn() && host.canCommand() && (role.local || role.role === "full"); }
        // Red warnings: a train not on autopilot shares track with one that is. { routeKey: [text] }
        function manualWarnings() {
            if (!Dsp()) return {};
            var infos = routes.filter(function (rt) { return rt.result && !rt.result.error; }).map(function (rt) {
                return { key: rt.key, ids: idsArr(rt.trainId), name: trainLabel(rt), auto: !!apRouted(rt), result: rt.result };
            });
            if (!infos.some(function (i) { return i.auto; })) return {};
            return Dsp().manualWarnings(infos, host.getWorld(), R);
        }
        function toggleAhead(rt) {
            var e = apRouted(rt);
            var why = lineWhy();
            if (!e || why) { host.setHint(why || "The option works while this train's autopilot drives the route."); return; }
            var want = !(e.line_ahead !== false);
            var b = Dsp().buildLineAhead(e.id, want);
            if (b.error) { host.setHint("Line switches as the train approaches: " + b.error); return; }
            rt.lineAhead = want;
            Promise.resolve(host.sendCommand("autopilot", b.args, { timeoutMs: 6000, onAck: function (ev) {
                host.setHint("Line switches as the train approaches " + (want ? "on" : "off") + ": " + (ev ? (ev.ok ? "ok" : "refused") + (ev.msg ? " \u2014 " + ev.msg : "") : "no answer from the game"));
                render();
            } })).catch(function () {});
        }
        // Trains not on autopilot are reported to the game (watch) while an autopilot train drives a route, so it
        // can hold short of them; rate limited (one command per route every 8 s at most).
        var WATCH_EVERY_MS = 8000;
        function unwatch(rt) {
            var id = rt.watchId;
            rt.watchId = null;
            if (!id || !canSendDispatch()) return;
            if (!Dsp().isWatched(host.getWorld(), id)) return;
            Promise.resolve(host.sendCommand("autopilot", { action: "unwatch", id: id }, { timeoutMs: 6000 })).catch(function () {});
        }
        function syncWatches() {
            if (!canSendDispatch()) return;
            var w = host.getWorld();
            var autos = Ap() ? Ap().activeAutopilots(w).filter(function (e) { return e.has_route; }) : [];
            var now = Date.now();
            routes.forEach(function (rt) {
                var need = autos.length > 0 && rt.result && !rt.result.error && !apActive(rt);
                if (!need) { if (rt.watchId) unwatch(rt); return; }
                var ti = rt.train || trainInfo(rt);
                if (!ti || !ti.consist) return;
                var cars = ti.consist.cars.slice();
                if (rt.flip) cars.reverse();
                var b = Dsp().buildWatch({ route: rt, cars: cars, lead: ti.consist.lead });
                if (b.error) return;
                if (rt.watchId && rt.watchId !== b.args.id) unwatch(rt);
                rt.watchId = b.args.id;
                if (Dsp().isWatched(w, b.args.id, b.args.sig)) return;
                if (rt.watchAt && now - rt.watchAt < WATCH_EVERY_MS) return;
                rt.watchAt = now;
                Promise.resolve(host.sendCommand("autopilot", b.args, { timeoutMs: 6000 })).catch(function () {});
            });
        }
        setInterval(function () { try { syncWatches(); } catch (e) { /* next round */ } }, 2000);

        function lineWhy() {
            if (!role.local && role.role !== "full") return "View-only link: switch lining needs a full-control link.";
            if (!host.canCommand()) return "Switch commands work while you host a loaded world.";
            if (host.features().switches === false) return "Switch commands are turned off in this RRWorld build.";
            return "";
        }
        // XZX-39: how the focused route meets every other active route: [{ rt, shared: [ids], conflicts: [...] }]
        function overlapsOf(rt) {
            var out = [];
            if (!rt || !rt.result || rt.result.error) return out;
            routes.forEach(function (o) {
                if (o === rt || !o.result || o.result.error) return;
                var ov = R.routeOverlap(rt.result, o.result);
                if (ov.shared.length || ov.conflicts.length) out.push({ rt: o, shared: ov.shared, conflicts: ov.conflicts });
            });
            return out;
        }
        function overlapText(o) {
            var parts = [];
            if (o.shared.length) parts.push(o.shared.length + " shared track piece" + (o.shared.length === 1 ? "" : "s"));
            if (o.conflicts.length) parts.push(o.conflicts.length + " conflicting switch" + (o.conflicts.length === 1 ? "" : "es"));
            return "Overlap with " + trainLabel(o.rt) + ": " + parts.join(", ");
        }
        function lineSwitches() {
            var rt = route;
            if (!rt || !rt.plan || (rt.lining && !rt.lining.finished)) return;
            var cmds = rt.plan.commands.slice();
            if (!cmds.length) return;
            var why = lineWhy();
            if (why) { host.setHint(why); return; }
            // XZX-39: lining a switch another active route needs the other way would unline that train's path
            var hit = [], who = {};
            overlapsOf(rt).forEach(function (o) {
                o.conflicts.forEach(function (c) { (who[String(c.id)] = who[String(c.id)] || []).push(trainLabel(o.rt)); });
            });
            rt.plan.misaligned.forEach(function (e) { if (who[String(e.id)]) hit = hit.concat(who[String(e.id)]); });
            var nHit = rt.plan.misaligned.filter(function (e) { return !!who[String(e.id)]; }).length;
            if (hit.length) {
                var names = hit.filter(function (n, k) { return hit.indexOf(n) === k; }).join(", ");
                var msg = nHit + " of these switch" + (nHit === 1 ? " is" : "es are") + " also on the route of " + names +
                    ", lined the other way. Lining them now unlines that train's path. Line anyway?";
                var go = typeof window.confirm === "function" ? window.confirm(msg) : false;
                if (!go) { host.setHint("Switch lining cancelled (conflicts with " + names + ")."); return; }
            }
            var lining = rt.lining = { done: 0, total: cmds.length, msg: "Lining " + cmds.length + " switch" + (cmds.length === 1 ? "" : "es") + "\u2026", failed: false };
            render();
            var next = function () {
                if (rt.lining !== lining) return;
                if (!cmds.length) { lining.msg = "Lined " + lining.done + " of " + lining.total + "."; lining.finished = true; render(); return; }
                var c = cmds.shift();
                Promise.resolve(host.sendCommand(c.cmd, c.args, {
                    onAck: function (ev) {
                        if (rt.lining !== lining) return;
                        if (ev && ev.ok) { lining.done++; lining.msg = "Lined " + lining.done + " of " + lining.total + "\u2026"; render(); next(); }
                        else {
                            lining.failed = true; lining.finished = true;
                            lining.msg = "Stopped at " + (lining.done + 1) + " of " + lining.total + ": " + (ev ? (ev.msg || "failed") : "no reply from the game");
                            render();
                        }
                    }
                })).catch(function (e) {
                    if (rt.lining !== lining) return;
                    lining.failed = true; lining.finished = true; lining.msg = "Stopped: " + (e && e.message ? e.message : "request failed");
                    render();
                });
            };
            next();
        }

        // ---- panel ----
        function row(parent, name, value, cls) {
            var r = el("div", "row" + (cls ? " " + cls : ""));
            r.appendChild(el("span", null, name));
            var v = el("span", null, value);
            r.appendChild(v);
            parent.appendChild(r);
            return r;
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

        // XZX-39: route status for a pill (short)
        function routeStatus(rt) {
            if (!rt.dest) return mode === "dest" && rt === route ? "picking" : "no destination";
            var r = rt.result;
            if (!r) return "\u2026";
            if (r.error) return "no route";
            var mis = rt.plan ? rt.plan.misaligned.length : 0;
            var ap = host.routeStatus ? host.routeStatus(rt) : "";
            return R.fmtDist(r.length) + (mis ? " \u00b7 " + mis + " to line" : " \u00b7 lined") + (ap ? " \u00b7 " + ap : "");
        }
        // Switcher bar: one coloured pill per route (click focuses), Clear route (focused), Clear all (2+).
        function switcher() {
            var bar2 = el("div", "route-switcher");
            routes.forEach(function (rt) {
                var pill = el("button", "route-pill" + (rt === route ? " focused" : ""));
                pill.type = "button";
                pill.setAttribute("aria-pressed", rt === route ? "true" : "false");
                pill.style.borderColor = rt.color;
                var dot = el("i");
                dot.style.background = rt.color;
                pill.appendChild(dot);
                pill.appendChild(el("b", null, trainLabel(rt)));
                pill.appendChild(el("span", null, routeStatus(rt)));
                pill.title = "Show the route of " + trainLabel(rt);
                pill.addEventListener("click", function () { if (rt !== route) { if (mode) setMode(null); focus(rt); } });
                bar2.appendChild(pill);
            });
            var acts = el("div", "actions");
            button(acts, "Clear route", clear, { title: "Clear the route of " + trainLabel(route) + " only" });
            if (routes.length > 1) button(acts, "Clear all", clearAll, { title: "Clear all " + routes.length + " routes" });
            button(acts, "+ Another train", function () { setMode("train"); }, { title: "Route another train; its route is added in its own colour" });
            bar2.appendChild(acts);
            panel.appendChild(bar2);
            // overlap / conflict warning for the focused route
            overlapsOf(route).forEach(function (o) {
                var w = el("p", "route-overlap " + (o.conflicts.length ? "conflict" : "shared"), overlapText(o));
                w.style.borderLeftColor = o.rt.color;
                panel.appendChild(w);
            });
            // XZX-45: who has the shared track / who holds short, and trains that are not on autopilot
            if (Dsp()) {
                Dsp().sectionLines(host.getWorld(), idsArr(route.trainId), nameOf).forEach(function (l) {
                    var n = el("p", "route-overlap ds-line " + l.cls, l.text);
                    var hr = l.holder != null ? routeOfId(l.holder) : null;
                    if (hr) n.style.borderLeftColor = hr.color;
                    panel.appendChild(n);
                });
                (manualWarnings()[route.key] || []).forEach(function (t) {
                    panel.appendChild(el("p", "route-overlap conflict ds-manual", t));
                });
            }
        }

        function waypointSection() {
            var list = (route && route.waypoints) || [];
            var box = el("div", "route-vias");
            box.appendChild(el("div", "route-sw-title", list.length
                ? list.length + " waypoint" + (list.length === 1 ? "" : "s")
                : "No waypoints"));
            if (!list.length) {
                box.appendChild(el("p", "route-note small", "Add a waypoint to steer which track or siding the train takes. Toggle stop-and-reverse for a switchback, wye, or backing into a siding."));
            } else {
                var ol = el("ol", "route-via-list");
                list.forEach(function (w, i) {
                    var li = el("li", w.reverse ? "rev" : "via");
                    var title = (i + 1) + ". " + (w.label || "Track") + (w.reverse ? " · stop and reverse" : " · pass-through");
                    li.appendChild(el("span", "via-name", title));
                    var rowb = el("div", "via-acts");
                    button(rowb, w.reverse ? "Pass-through" : "Stop and reverse", function () { toggleReverse(i); },
                        { title: w.reverse ? "Keep going through this waypoint without stopping" : "Stop here, reverse the train, and continue" });
                    button(rowb, "Up", function () { moveWaypoint(i, -1); }, { disabled: i === 0, title: "Move this waypoint earlier" });
                    button(rowb, "Down", function () { moveWaypoint(i, 1); }, { disabled: i === list.length - 1, title: "Move this waypoint later" });
                    button(rowb, "Remove", function () { removeWaypoint(i); }, { title: "Remove this waypoint" });
                    li.appendChild(rowb);
                    li.addEventListener("click", function (ev) {
                        if (ev.target && ev.target.tagName === "BUTTON") return;
                        host.centerOn(w.x, w.y);
                    });
                    ol.appendChild(li);
                });
                box.appendChild(ol);
            }
            panel.appendChild(box);
        }
        function render() {
            btn.setAttribute("aria-pressed", mode || routes.length ? "true" : "false");
            btn.textContent = routes.length > 1 ? "Routes (" + routes.length + ")" : "Route";
            if (!route || !shown) { panel.hidden = true; panel.textContent = ""; return; }
            panel.hidden = false;
            panel.textContent = "";
            var head = el("div", "route-head");
            head.appendChild(el("h2", null, routes.length > 1 ? "Routes" : "Route"));
            button(head, "Hide", function () { shown = false; render(); }, { title: "Fold this panel away; the routes stay on the map (the Route button brings it back)" });
            panel.appendChild(head);
            switcher();
            var ti = route.train || trainInfo(route);
            var f = host.frameById(route.trainId);
            row(panel, "From", f ? host.frameTitle(f) + (ti && ti.cars > 1 ? " (train of " + ti.cars + ")" : "") : "train not found");
            if (!route.dest) {
                panel.appendChild(el("p", "route-note", mode === "dest" ? "Click a track, switch or industry on the map to route there." : "Pick a destination."));
                var a0 = el("div", "actions");
                button(a0, "Pick destination", function () { setMode("dest"); });
                button(a0, "Clear route", clear);
                panel.appendChild(a0);
                return;
            }
            row(panel, "To", route.dest.label);
            waypointSection();
            var r = route.result;
            if (!r || r.error) {
                panel.appendChild(el("p", "route-note missing", "No route: " + (r ? r.error : "not computed") + "."));
                var a1 = el("div", "actions");
                button(a1, "Add waypoint", function () { setMode("via"); });
                button(a1, "New destination", function () { setMode("dest"); });
                button(a1, "Flip direction", function () { route.flip = !route.flip; compute(true); render(); host.redraw(); });
                button(a1, "Clear route", clear);
                panel.appendChild(a1);
                return;
            }
            var startEnd = route.flip ? "rear end" : "front";
            row(panel, "Start", "train " + startEnd + (r.reversed ? ", backing up" : ", heading out"));
            row(panel, "Length", R.fmtDist(r.length));
            var p = route.profile;
            if (p && p.points.length) {
                row(panel, "Elevation", "+" + R.fmtFt(p.rise) + " / \u2212" + R.fmtFt(p.fall) + " (net " + (p.net >= 0 ? "+" : "\u2212") + R.fmtFt(Math.abs(p.net)) + ")");
            }
            // XZX-48: sharp curves the autopilot slows for (tinted on the map)
            if (route.curve && window.RailCurve) {
                var cs = window.RailCurve.summary(route.curve);
                row(panel, "Curves", cs || "no sharp curves");
            }
            // switches
            var plan = route.plan;
            var swBox = el("div", "route-switches");
            var nMis = plan ? plan.misaligned.length : 0;
            var title = el("div", "route-sw-title" + (nMis ? " bad" : " good"),
                plan ? plan.switches.length + " switch" + (plan.switches.length === 1 ? "" : "es") + " on route \u00b7 " + plan.aligned + " lined \u00b7 " + nMis + " against" : "");
            swBox.appendChild(title);
            if (plan && plan.conflicts.length) swBox.appendChild(el("div", "route-note missing", "Route uses a switch twice in different directions; the autopilot (lining as it approaches) throws it for the second pass once the whole train has cleared it, otherwise line it as you go."));
            var apR = apRouted(route);
            var dsw = Dsp() && apR ? Dsp().switchStatus(dEntry(route)) : {};
            if (plan && plan.switches.length) {
                var ul = el("ol", "route-sw-list");
                plan.switches.forEach(function (s) {
                    var cls = (route.result.switches.filter(function (x) { return x.id === s.id; })[0] || {}).cls;
                    var ds = dsw[String(s.cmdId != null ? s.cmdId : s.id).toUpperCase()] || null;
                    var li = el("li", (s.aligned ? "ok" : (s.unknown ? "unknown" : "bad")) + (ds ? " ds-" + String(ds.status).replace(/\s+/g, "-") : ""));
                    li.textContent = legName(cls, s.required) + (s.facing ? " (facing)" : " (trailing)") +
                        (s.aligned ? " \u2713" : " \u2190 now " + legName(cls, s.current)) +
                        (ds ? " \u00b7 " + Dsp().statusText(ds) : "");
                    li.title = "Switch " + s.id + ": needs state " + s.required + ", now " + (s.current == null ? "unknown" : s.current);
                    li.addEventListener("click", function () { host.centerOn(s.x, s.y); });
                    ul.appendChild(li);
                });
                swBox.appendChild(ul);
            }
            panel.appendChild(swBox);
            var why = lineWhy();
            var viewOnly = !role.local && role.role !== "full";
            // XZX-45: "Line switches as the train approaches" (on by default; only while the autopilot drives this route)
            var aheadOn = apR ? apR.line_ahead !== false : route.lineAhead !== false;
            if (dispatchOn()) {
                var opt = el("div", "actions route-ahead");
                var ab = button(opt, "Line switches as the train approaches: " + (aheadOn ? "ON" : "OFF"), function () { toggleAhead(route); },
                    { cls: "ap-toggle " + (aheadOn ? "on" : "off"), disabled: viewOnly || !apR || !!why,
                      title: apR ? "The autopilot throws each switch only when the train is within its braking distance + 200 ft (at least 500 ft), never under a car, and holds short when it can't" : "Only for a train on autopilot that drives this route" });
                ab.id = "route-ahead";
                ab.setAttribute("aria-pressed", aheadOn ? "true" : "false");
                panel.appendChild(opt);
                if (!apR) panel.appendChild(el("p", "route-note small ds-note", apActive(route)
                    ? "This train's cruise has no route; engage it again with this route shown to line as it approaches."
                    : "Not on autopilot: lining as the train approaches needs Auto-stop (or Cruise) on this route. Use Line switches to line them now."));
                var ht = apR && Dsp() ? Dsp().holdText(apR, nameOf) : "";
                if (ht) panel.appendChild(el("p", "ap-badge hold ds-hold", ht));
            }
            var acts = el("div", "actions");
            var aheadLines = !!(apR && aheadOn && dispatchOn());
            if (!viewOnly) {
                var lb = button(acts, nMis ? "Line " + nMis + " switch" + (nMis === 1 ? "" : "es") : "All switches lined", lineSwitches,
                    { cls: "primary", disabled: !nMis || !!why || aheadLines || (route.lining && !route.lining.finished),
                      title: why || (aheadLines ? "The autopilot lines these as the train approaches (turn that option off to line them all now)" : "Sends one switch command per misaligned switch, in route order, waiting for each ack") });
                lb.id = "route-line";
            }
            button(acts, "Flip direction", function () { route.flip = !route.flip; route.lining = null; compute(true); render(); host.redraw(); },
                { title: "Route from the other end of the train" });
            button(acts, "Add waypoint", function () { setMode("via"); },
                { title: "Click a track on the map to steer this route through that spot" });
            button(acts, "New destination", function () { setMode("dest"); });
            button(acts, "Clear route", clear);
            panel.appendChild(acts);
            if (viewOnly) panel.appendChild(el("p", "route-note", "View-only link: you can trace routes but not line switches."));
            else if (why && nMis) panel.appendChild(el("p", "route-note", why));
            if (route.lining) panel.appendChild(el("p", "route-note" + (route.lining.failed ? " missing" : ""), route.lining.msg));
            if (host.routeExtras) host.routeExtras(panel, { route: route, trainInfo: ti, role: role });   // XZX-36 auto-stop
            // grade
            if (p && p.points.length > 1) {
                var g = el("div", "route-grade");
                var mg = ti && ti.maxGrade;
                g.appendChild(el("div", null, "Max uphill " + fmtPct(p.maxUp) + " \u00b7 max downhill " + fmtPct(p.maxDown)));
                if (mg != null) {
                    var ex = p.exceed || [];
                    var line = ex.length
                        ? "Exceeds train max grade " + mg.toFixed(1) + "% on " + ex.length + " stretch" + (ex.length === 1 ? "" : "es") + " (peak " + fmtPct(Math.max.apply(null, ex.map(function (e) { return e.peak; }))) + ")"
                        : "Within train max grade " + mg.toFixed(1) + "%";
                    g.appendChild(el("div", ex.length ? "route-exceed" : "route-within", line));
                } else {
                    g.appendChild(el("div", "route-note", "Train max grade unknown (needs a loco with TE in the train)."));
                }
                g.appendChild(chart(p, mg));
                var legend = el("div", "route-legend");
                [["gentle", "< " + R.GRADE_GENTLE + "%"], ["moderate", R.GRADE_GENTLE + "\u2013" + R.GRADE_MODERATE + "%"], ["steep", "> " + R.GRADE_MODERATE + "%"]].forEach(function (b) {
                    var s = el("span", null, b[1]);
                    var i = el("i");
                    i.style.background = BAND_COLOR[b[0]];
                    s.insertBefore(i, s.firstChild);
                    legend.appendChild(s);
                });
                if (mg != null) { var s2 = el("span", null, "over train max"); var i2 = el("i"); i2.style.background = EXCEED_COLOR; s2.insertBefore(i2, s2.firstChild); legend.appendChild(s2); }
                g.appendChild(legend);
                panel.appendChild(g);
            }
        }

        // Elevation strip (ft, coloured by grade band) over a grade strip (%) with the train max as a dashed line.
        function chart(p, maxGrade) {
            var W = 300, H1 = 84, H2 = 46, PADL = 34, PADR = 6, GAP = 6;
            var H = H1 + GAP + H2 + 14;
            var root = svg("svg", { viewBox: "0 0 " + W + " " + H, width: "100%", "class": "route-chart", role: "img" });
            var pts = p.points, L = p.length || 1;
            var buckets = Math.min(pts.length, 240);
            var sampled = [];
            for (var b = 0; b < buckets; b++) {
                var i0 = Math.floor(b * pts.length / buckets), i1 = Math.max(i0 + 1, Math.floor((b + 1) * pts.length / buckets));
                var pk = pts[i0], zs = 0, n = 0;
                for (var i = i0; i < i1 && i < pts.length; i++) { zs += pts[i].z; n++; if (Math.abs(pts[i].grade) > Math.abs(pk.grade)) pk = pts[i]; }
                sampled.push({ d: pts[Math.min(i1, pts.length) - 1].d, z: zs / n, grade: pk.grade, idx: i0 });
            }
            var minZ = p.minZ, maxZ = p.maxZ;
            if (maxZ - minZ < 300) { var mid = (maxZ + minZ) / 2; minZ = mid - 150; maxZ = mid + 150; }
            var X = function (d) { return PADL + (W - PADL - PADR) * d / L; };
            var Y = function (z) { return 4 + (H1 - 8) * (1 - (z - minZ) / (maxZ - minZ)); };
            // exceed bands
            (p.exceed || []).forEach(function (e) {
                root.appendChild(svg("rect", { x: X(e.from), y: 0, width: Math.max(1.5, X(e.to) - X(e.from)), height: H1 + GAP + H2, fill: EXCEED_COLOR, "fill-opacity": "0.18" }));
            });
            // elevation area
            var area = "M" + X(0) + "," + H1;
            sampled.forEach(function (s) { area += " L" + X(s.d).toFixed(1) + "," + Y(s.z).toFixed(1); });
            area += " L" + X(L) + "," + H1 + " Z";
            root.appendChild(svg("path", { d: area, fill: "#3a463c", "fill-opacity": "0.55" }));
            for (var k = 1; k < sampled.length; k++) {
                var a = sampled[k - 1], c = sampled[k];
                var over = maxGrade != null && c.grade > maxGrade;
                root.appendChild(svg("line", { x1: X(a.d).toFixed(1), y1: Y(a.z).toFixed(1), x2: X(c.d).toFixed(1), y2: Y(c.z).toFixed(1),
                    stroke: over ? EXCEED_COLOR : BAND_COLOR[R.gradeBand(c.grade)], "stroke-width": "2.2", "stroke-linecap": "round" }));
            }
            var tz = function (z, y) {
                var t = svg("text", { x: PADL - 3, y: y, "text-anchor": "end", "class": "axis" });
                t.textContent = R.fmtFt(z);
                root.appendChild(t);
            };
            tz(maxZ, 10); tz(minZ, H1 - 2);
            // grade strip
            var top2 = H1 + GAP;
            var gMax = Math.max(2, Math.ceil(Math.max(Math.abs(p.maxUp), Math.abs(p.maxDown), maxGrade || 0)));
            var GY = function (g) { return top2 + H2 / 2 - (H2 / 2 - 2) * Math.max(-1, Math.min(1, g / gMax)); };
            root.appendChild(svg("line", { x1: PADL, x2: W - PADR, y1: GY(0), y2: GY(0), stroke: "#6b756c", "stroke-width": "1" }));
            var bw = Math.max(1, (W - PADL - PADR) / sampled.length);
            sampled.forEach(function (s) {
                var y0 = GY(0), y1 = GY(s.grade);
                var over = maxGrade != null && s.grade > maxGrade;
                root.appendChild(svg("rect", { x: (X(s.d) - bw).toFixed(1), y: Math.min(y0, y1).toFixed(1), width: bw.toFixed(2), height: Math.max(0.6, Math.abs(y1 - y0)).toFixed(1),
                    fill: over ? EXCEED_COLOR : BAND_COLOR[R.gradeBand(s.grade)] }));
            });
            if (maxGrade != null) {
                root.appendChild(svg("line", { x1: PADL, x2: W - PADR, y1: GY(maxGrade), y2: GY(maxGrade), stroke: EXCEED_COLOR, "stroke-width": "1.2", "stroke-dasharray": "4 3" }));
                var tm = svg("text", { x: W - PADR, y: GY(maxGrade) - 2, "text-anchor": "end", "class": "axis exceed" });
                tm.textContent = "train max " + maxGrade.toFixed(1) + "%";
                root.appendChild(tm);
            }
            var tg = svg("text", { x: PADL - 3, y: GY(gMax) + 8, "text-anchor": "end", "class": "axis" }); tg.textContent = "+" + gMax + "%"; root.appendChild(tg);
            var tg2 = svg("text", { x: PADL - 3, y: GY(-gMax), "text-anchor": "end", "class": "axis" }); tg2.textContent = "\u2212" + gMax + "%"; root.appendChild(tg2);
            var td = svg("text", { x: PADL, y: H - 2, "class": "axis" }); td.textContent = "0"; root.appendChild(td);
            var td2 = svg("text", { x: W - PADR, y: H - 2, "text-anchor": "end", "class": "axis" }); td2.textContent = R.fmtDist(L); root.appendChild(td2);
            // hover readout
            var cursor = svg("line", { x1: 0, x2: 0, y1: 0, y2: H1 + GAP + H2, stroke: "#fff4b0", "stroke-width": "1", visibility: "hidden" });
            root.appendChild(cursor);
            var readout = svg("text", { x: (PADL + W) / 2, y: H - 2, "text-anchor": "middle", "class": "axis readout" });
            root.appendChild(readout);
            root.addEventListener("pointermove", function (ev) {
                var rect = root.getBoundingClientRect();
                var vx = (ev.clientX - rect.left) * W / Math.max(1, rect.width);
                var d = Math.max(0, Math.min(L, (vx - PADL) / (W - PADL - PADR) * L));
                var lo = 0, hi = pts.length - 1;
                while (hi - lo > 1) { var m = (lo + hi) >> 1; if (pts[m].d < d) lo = m; else hi = m; }
                var q = pts[hi];
                hoverIdx = hi;
                cursor.setAttribute("x1", X(q.d)); cursor.setAttribute("x2", X(q.d)); cursor.setAttribute("visibility", "visible");
                readout.textContent = R.fmtDist(q.d) + " \u00b7 " + R.fmtFt(q.z) + " \u00b7 " + fmtPct(q.grade);
                host.redraw();
            });
            root.addEventListener("pointerleave", function () { hoverIdx = -1; cursor.setAttribute("visibility", "hidden"); readout.textContent = ""; host.redraw(); });
            return root;
        }

        // ---- canvas drawing (screen space via host.worldToScreen, so it follows the map's rotation) ----
        function strokePts(ctx, pts, i0, i1) {
            ctx.beginPath();
            for (var i = i0; i <= i1; i++) {
                var s = host.worldToScreen(pts[i].x, pts[i].y);
                if (i === i0) ctx.moveTo(s.sx, s.sy); else ctx.lineTo(s.sx, s.sy);
            }
            ctx.stroke();
        }
        // Other (unfocused) routes: their own colour, thinner, under the focused one; start dot + destination flag.
        function drawOther(rt, ctx) {
            if (!rt.profile || !rt.result || rt.result.error) return;
            var pts = rt.profile.points;
            if (pts.length < 2) return;
            ctx.save();
            ctx.lineCap = "round";
            ctx.lineJoin = "round";
            ctx.globalAlpha = 0.85;
            ctx.strokeStyle = "rgba(8,14,20,0.7)";
            ctx.lineWidth = 7;
            strokePts(ctx, pts, 0, pts.length - 1);
            ctx.strokeStyle = rt.color;
            ctx.lineWidth = 3.5;
            strokePts(ctx, pts, 0, pts.length - 1);
            ctx.restore();
        }
        function drawFlag(ctx, z, color, size) {
            var k = size || 1;
            ctx.lineWidth = 2;
            ctx.strokeStyle = "#0b1410";
            ctx.fillStyle = color;
            ctx.beginPath();
            ctx.moveTo(z.sx, z.sy); ctx.lineTo(z.sx, z.sy - 22 * k); ctx.lineTo(z.sx + 13 * k, z.sy - 17 * k); ctx.lineTo(z.sx, z.sy - 12 * k);
            ctx.closePath(); ctx.fill(); ctx.stroke();
            ctx.beginPath(); ctx.arc(z.sx, z.sy, 3.5 * k, 0, Math.PI * 2); ctx.fill(); ctx.stroke();
        }
        function drawPath() {
            if (!routes.length) return;
            var ctx = host.ctx;
            routes.forEach(function (rt) { if (rt !== route) drawOther(rt, ctx); });
            if (!route || !route.profile || !route.result || route.result.error) return;
            var color = route.color || ROUTE_COLOR;
            var pts = route.profile.points;
            if (pts.length < 2) return;
            ctx.save();
            ctx.lineCap = "round";
            ctx.lineJoin = "round";
            ctx.strokeStyle = "rgba(8,14,20,0.85)";
            ctx.lineWidth = 9;
            strokePts(ctx, pts, 0, pts.length - 1);
            ctx.strokeStyle = color;
            ctx.lineWidth = 4.5;
            strokePts(ctx, pts, 0, pts.length - 1);
            (route.profile.exceed || []).forEach(function (e) {
                ctx.strokeStyle = EXCEED_COLOR;
                ctx.lineWidth = 5;
                strokePts(ctx, pts, Math.max(0, e.i0 - 1), e.i1);
            });
            // XZX-48: sharp curves (the autopilot slows for them), dashed over the route line
            if (route.curve && window.RailCurve) {
                ctx.save();
                ctx.setLineDash([6, 5]);
                ctx.lineCap = "butt";
                ctx.strokeStyle = CURVE_COLOR;
                ctx.lineWidth = 3;
                window.RailCurve.sharp(route.curve).forEach(function (c) { strokePts(ctx, pts, c.i0, Math.min(pts.length - 1, c.i1)); });
                ctx.restore();
            }
            // direction chevrons every ~90 px
            var acc = 0, prev = host.worldToScreen(pts[0].x, pts[0].y);
            ctx.fillStyle = "#e9f8ff";
            for (var i = 1; i < pts.length; i++) {
                var s = host.worldToScreen(pts[i].x, pts[i].y);
                var dx = s.sx - prev.sx, dy = s.sy - prev.sy, dl = Math.hypot(dx, dy);
                acc += dl;
                if (acc > 90 && dl > 0.01) {
                    acc = 0;
                    var ux = dx / dl, uy = dy / dl;
                    ctx.beginPath();
                    ctx.moveTo(s.sx + ux * 5, s.sy + uy * 5);
                    ctx.lineTo(s.sx - ux * 3 - uy * 3.5, s.sy - uy * 3 + ux * 3.5);
                    ctx.lineTo(s.sx - ux * 3 + uy * 3.5, s.sy - uy * 3 - ux * 3.5);
                    ctx.closePath();
                    ctx.fill();
                }
                prev = s;
            }
            ctx.restore();
            drawReserved(ctx);
        }
        // XZX-45: track reserved for a train (world.dispatch.sections) in that train's route colour, dashed.
        function drawReserved(ctx) {
            var D = Dsp(), w = host.getWorld();
            var secs = w && w.dispatch && Array.isArray(w.dispatch.sections) ? w.dispatch.sections : [];
            if (!D || !secs.length) return;
            ctx.save();
            ctx.lineCap = "butt";
            ctx.lineJoin = "round";
            ctx.setLineDash([12, 7]);
            secs.forEach(function (sec) {
                if (!sec || sec.holder == null) return;
                var hr = routeOfId(sec.holder);
                var color = hr ? hr.color : "#ffb020";
                var want = {};
                (sec.pieces || []).forEach(function (p) { want[String(p).toUpperCase()] = true; });
                routes.forEach(function (rt) {
                    if (!rt.profile || !rt.result || rt.result.error) return;
                    var pts = rt.profile.points, segs = rt.result.segments || [];
                    var i0 = -1;
                    for (var i = 0; i <= pts.length; i++) {
                        var sg = i < pts.length ? segs[pts[i].seg] : null;
                        var k = sg && sg.id != null ? String(sg.id).toUpperCase() : null;
                        var hit = !!(k && want[k]);
                        if (hit && i0 < 0) i0 = Math.max(0, i - 1);
                        if (!hit && i0 >= 0) {
                            ctx.strokeStyle = "rgba(8,14,20,0.9)"; ctx.lineWidth = 11; strokePts(ctx, pts, i0, i - 1);
                            ctx.strokeStyle = color; ctx.lineWidth = 7; strokePts(ctx, pts, i0, i - 1);
                            i0 = -1;
                        }
                    }
                });
            });
            ctx.restore();
        }
        // XZX-45: hold-short marker (red bar across the track) where a held train will stop.
        function drawHolds(ctx) {
            routes.forEach(function (rt) {
                if (!rt.profile || !rt.result || rt.result.error) return;
                var e = apRouted(rt);
                var de = dEntry(rt);
                var hc = de && de.hold_cm != null ? Number(de.hold_cm) : (e && e.hold_cm != null ? Number(e.hold_cm) : null);
                if (hc == null || !isFinite(hc) || !e) return;
                var pts = rt.profile.points;
                if (pts.length < 2) return;
                var i = 1;
                while (i < pts.length - 1 && pts[i].d < hc) i++;
                var a = host.worldToScreen(pts[i - 1].x, pts[i - 1].y), b = host.worldToScreen(pts[i].x, pts[i].y);
                var span = pts[i].d - pts[i - 1].d, t = span > 0 ? Math.max(0, Math.min(1, (hc - pts[i - 1].d) / span)) : 0;
                var mx = a.sx + (b.sx - a.sx) * t, my = a.sy + (b.sy - a.sy) * t;
                var dx = b.sx - a.sx, dy = b.sy - a.sy, dl = Math.hypot(dx, dy) || 1;
                var nx = -dy / dl, ny = dx / dl;
                ctx.lineCap = "round";
                ctx.strokeStyle = "#0b1410"; ctx.lineWidth = 7;
                ctx.beginPath(); ctx.moveTo(mx - nx * 12, my - ny * 12); ctx.lineTo(mx + nx * 12, my + ny * 12); ctx.stroke();
                ctx.strokeStyle = "#ff4a4a"; ctx.lineWidth = 4;
                ctx.beginPath(); ctx.moveTo(mx - nx * 12, my - ny * 12); ctx.lineTo(mx + nx * 12, my + ny * 12); ctx.stroke();
                ctx.font = "bold 10px sans-serif"; ctx.textAlign = "left"; ctx.textBaseline = "middle";
                ctx.fillStyle = "#ff4a4a"; ctx.fillText("HOLD", mx + nx * 15, my + ny * 15);
            });
        }
        function drawWaypoints(ctx, rt) {
            ((rt && rt.waypoints) || []).forEach(function (w, i) {
                var p = host.worldToScreen(w.x, w.y);
                ctx.lineWidth = 2;
                ctx.strokeStyle = "#0b1410";
                ctx.fillStyle = w.reverse ? "#ff9f40" : (rt.color || ROUTE_COLOR);
                if (w.reverse) {
                    ctx.beginPath();
                    ctx.moveTo(p.sx, p.sy - 9); ctx.lineTo(p.sx + 9, p.sy); ctx.lineTo(p.sx, p.sy + 9); ctx.lineTo(p.sx - 9, p.sy);
                    ctx.closePath(); ctx.fill(); ctx.stroke();
                } else {
                    ctx.beginPath(); ctx.arc(p.sx, p.sy, 8, 0, Math.PI * 2); ctx.fill(); ctx.stroke();
                }
                ctx.font = "bold 10px sans-serif"; ctx.textAlign = "center"; ctx.textBaseline = "middle";
                ctx.fillStyle = "#0b1410";
                ctx.fillText(String(i + 1) + (w.reverse ? "R" : ""), p.sx, p.sy + 0.5);
            });
        }
        function hitWaypoint(sx, sy) {
            var best = null, bestD = 14;
            routes.forEach(function (rt) {
                ((rt && rt.waypoints) || []).forEach(function (w, i) {
                    var p = host.worldToScreen(w.x, w.y);
                    var d = Math.hypot(p.sx - sx, p.sy - sy);
                    if (d < bestD) { bestD = d; best = { rt: rt, i: i, w: w }; }
                });
            });
            return best;
        }
        function clickMark(sx, sy) {
            var hit = hitWaypoint(sx, sy);
            if (!hit) return false;
            if (hit.rt !== route) focus(hit.rt);
            host.setHint("Waypoint " + (hit.i + 1) + (hit.w.reverse ? " (stop and reverse)" : " (pass-through)") +
                ". Use the route panel to reorder, toggle reverse, or remove it.");
            host.centerOn(hit.w.x, hit.w.y);
            render();
            return true;
        }
        function drawMarks() {
            if (!routes.length) return;
            var ctx = host.ctx;
            ctx.save();
            // XZX-39: the other routes' start dot + destination flag in their colours
            routes.forEach(function (rt) {
                if (rt === route || !rt.profile || !rt.result || rt.result.error || !rt.profile.points.length) return;
                var p2 = rt.profile.points;
                var a2 = host.worldToScreen(p2[0].x, p2[0].y), z2 = host.worldToScreen(p2[p2.length - 1].x, p2[p2.length - 1].y);
                ctx.lineWidth = 2; ctx.strokeStyle = "#0b1410"; ctx.fillStyle = rt.color;
                ctx.beginPath(); ctx.arc(a2.sx, a2.sy, 4.5, 0, Math.PI * 2); ctx.fill(); ctx.stroke();
                drawFlag(ctx, z2, rt.color, 0.85);
                drawWaypoints(ctx, rt);
            });
            if (!route) { ctx.restore(); return; }
            var r = route.result;
            if (r && !r.error && route.profile && route.profile.points.length) {
                var pts = route.profile.points;
                var a = host.worldToScreen(pts[0].x, pts[0].y), z = host.worldToScreen(pts[pts.length - 1].x, pts[pts.length - 1].y);
                ctx.lineWidth = 2;
                ctx.strokeStyle = "#0b1410";
                ctx.fillStyle = "#5fe07a";
                ctx.beginPath(); ctx.arc(a.sx, a.sy, 6, 0, Math.PI * 2); ctx.fill(); ctx.stroke();
                // destination flag
                drawFlag(ctx, z, route.color || ROUTE_COLOR, 1);
                drawWaypoints(ctx, route);
                // XZX-39: switches another active route needs the other way: amber ring with "!"
                overlapsOf(route).forEach(function (o) {
                    o.conflicts.forEach(function (c) {
                        if (c.x == null) return;
                        var q = host.worldToScreen(c.x, c.y);
                        ctx.beginPath(); ctx.arc(q.sx, q.sy, 14, 0, Math.PI * 2);
                        ctx.strokeStyle = "#ffb020"; ctx.lineWidth = 3; ctx.stroke();
                        ctx.font = "bold 11px sans-serif"; ctx.textAlign = "center"; ctx.textBaseline = "middle";
                        ctx.fillStyle = "#ffb020"; ctx.fillText("!", q.sx + 15, q.sy - 13);
                    });
                });
                // switches: green = lined for the route, red = lined against, amber = unknown; number = order on the route
                (route.plan ? route.plan.switches : []).forEach(function (s) {
                    var p = host.worldToScreen(s.x, s.y);
                    var col = s.aligned ? "#5fe07a" : (s.unknown ? "#f0b43c" : "#ff4a4a");
                    ctx.beginPath(); ctx.arc(p.sx, p.sy, s.aligned ? 6 : 9, 0, Math.PI * 2);
                    ctx.fillStyle = col; ctx.fill();
                    ctx.lineWidth = 2; ctx.strokeStyle = "#0b1410"; ctx.stroke();
                    if (!s.aligned) {
                        ctx.font = "bold 10px sans-serif"; ctx.textAlign = "center"; ctx.textBaseline = "middle";
                        ctx.fillStyle = "#1a0b0b"; ctx.fillText(String(s.order), p.sx, p.sy + 0.5);
                    }
                });
                if (hoverIdx >= 0 && hoverIdx < pts.length) {
                    var h = host.worldToScreen(pts[hoverIdx].x, pts[hoverIdx].y);
                    ctx.beginPath(); ctx.arc(h.sx, h.sy, 7, 0, Math.PI * 2);
                    ctx.strokeStyle = "#fff4b0"; ctx.lineWidth = 3; ctx.stroke();
                }
            } else if (route.dest) {
                var d = host.worldToScreen(route.dest.x, route.dest.y);
                ctx.strokeStyle = EXCEED_COLOR; ctx.lineWidth = 2;
                ctx.beginPath(); ctx.arc(d.sx, d.sy, 8, 0, Math.PI * 2); ctx.stroke();
                drawWaypoints(ctx, route);
            }
            drawHolds(ctx);   // XZX-45
            ctx.restore();
        }

        // "Route from this train" button for the engine / car panels.
        function addTrainButton(parent, item) {
            if (!item || !item.id) return;
            var box = el("div", "actions route-actions");
            var mine = routeFor(item.id);
            button(box, mine ? "Route: pick new destination" : (routes.length ? "Add route for this train" : "Route from this train"), function () {
                var cur = routeFor(item.id);
                if (cur) { route = cur; shown = true; setMode("dest"); }
                else startFor(item.id);
                render();
            }, { title: mine ? "Pick a new destination for this train's route (the other trains' routes stay)" :
                "Trace a route from this train's front to a spot you click, line its switches and see the grade profile" + (routes.length ? " (added next to the " + routes.length + " route" + (routes.length === 1 ? "" : "s") + " already shown)" : "") });
            parent.appendChild(box);
        }

        return {
            click: click,
            picking: function () { return !!mode; },
            drawPath: drawPath,
            drawMarks: drawMarks,
            addTrainButton: addTrainButton,
            clear: clear,
            // Programmatic use (and tests): route a train to a world spot.
            routeTo: function (frameId, x, y, label, snapCm) { startFor(frameId); return setDest({ x: x, y: y }, label || "Track", snapCm || 20000); },
            addWaypoint: function (x, y, label, snapCm) { return addWaypointAt({ x: x, y: y }, label || "Track", snapCm || 20000); },
            clickMark: clickMark,
            hitWaypoint: hitWaypoint,
            state: function () { return { mode: mode, route: route, routes: routes.slice(), lining: route ? route.lining : null, shown: shown }; },
            // XZX-39
            routes: function () { return routes.slice(); },
            routeFor: routeFor,
            focusTrain: function (frameId) { var rt = routeFor(frameId); if (rt && rt !== route && !mode) { focus(rt); return true; } return false; },
            focus: function (rt) { if (typeof rt === "number") rt = routes.filter(function (r) { return r.key === rt; })[0]; focus(rt); },
            clearAll: clearAll,
            overlaps: function (rt) { return overlapsOf(rt || route); },
            lineSwitches: lineSwitches,
            render: render,
            // XZX-48: the track graph and switch states (cruise without a route sends the curves around the loco)
            trackContext: function () { var g = graph(); return g ? { graph: g, stateOf: switchIndex().stateOf } : null; },
            // XZX-45
            routeForTrain: routeFor,
            manualWarnings: manualWarnings,
            syncWatches: syncWatches
        };
    }

    window.RailRouteUI = { create: create };
})();
