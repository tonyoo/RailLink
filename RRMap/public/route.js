// RailLink route finder (XZX-35): track graph, drivable pathfinding, switch lining plan and grade profile.
// Pure logic with no DOM, so the same file runs in the browser (window.RailRoute) and in Node tests (require).
// World units are game centimetres (x, y horizontal, z up), the same as world_tracks.json.
(function (root, factory) {
    if (typeof module === "object" && module.exports) module.exports = factory();
    else root.RailRoute = factory();
})(typeof self !== "undefined" ? self : this, function () {
    "use strict";

    var CM_PER_FT = 30.48;
    var FT_PER_MI = 5280;
    var LEG_KEYS = ["end1", "end2", "end3"];
    // Grade colour bands in percent (absolute grade): gentle < 1.5, moderate < 3, steep above.
    var GRADE_GENTLE = 1.5;
    var GRADE_MODERATE = 3;

    function num(v) { return typeof v === "number" && isFinite(v) ? v : null; }
    function isPt(p) { return !!p && num(p.x) != null && num(p.y) != null; }
    function z0(v) { return num(v) == null ? 0 : v; }

    // ---- Hermite geometry (same curve the map draws and XZX-28 uses for grade) -------------------
    function herm(p0, m0, p1, m1, t) {
        var t2 = t * t, t3 = t2 * t;
        return (2 * t3 - 3 * t2 + 1) * p0 + (t3 - 2 * t2 + t) * m0 + (-2 * t3 + 3 * t2) * p1 + (t3 - t2) * m1;
    }
    function hermD(p0, m0, p1, m1, t) {
        var t2 = t * t;
        return (6 * t2 - 6 * t) * p0 + (3 * t2 - 4 * t + 1) * m0 + (-6 * t2 + 6 * t) * p1 + (3 * t2 - 2 * t) * m1;
    }
    function vec(p) { return { x: p.x, y: p.y, z: z0(p.z) }; }
    function sub(a, b) { return { x: a.x - b.x, y: a.y - b.y, z: z0(a.z) - z0(b.z) }; }
    function len3(v) { return Math.sqrt(v.x * v.x + v.y * v.y + z0(v.z) * z0(v.z)); }
    function scaleTo(v, L) {
        var l = len3(v);
        if (!(l > 1e-9)) return null;
        return { x: v.x / l * L, y: v.y / l * L, z: z0(v.z) / l * L };
    }
    function neg(v) { return { x: -v.x, y: -v.y, z: -z0(v.z) }; }
    function tangentOk(m) { return !!m && num(m.x) != null && num(m.y) != null; }

    function curveAt(g, t) {
        return {
            x: herm(g.p0.x, g.m0.x, g.p1.x, g.m1.x, t),
            y: herm(g.p0.y, g.m0.y, g.p1.y, g.m1.y, t),
            z: herm(g.p0.z, g.m0.z, g.p1.z, g.m1.z, t)
        };
    }
    function curveD(g, t) {
        return {
            x: hermD(g.p0.x, g.m0.x, g.p1.x, g.m1.x, t),
            y: hermD(g.p0.y, g.m0.y, g.p1.y, g.m1.y, t),
            z: hermD(g.p0.z, g.m0.z, g.p1.z, g.m1.z, t)
        };
    }
    // Spline piece from a track entry; a missing tangent means a straight piece.
    function trackCurve(tr) {
        var p0 = vec(tr.start), p1 = vec(tr.end);
        var chord = sub(p1, p0);
        var m0 = tangentOk(tr.start_tangent) ? vec(tr.start_tangent) : chord;
        var m1 = tangentOk(tr.end_tangent) ? vec(tr.end_tangent) : m0;
        return { p0: p0, m0: m0, p1: p1, m1: m1 };
    }
    // Curve from p0 heading d0 to p1 arriving heading d1 (directions only; magnitudes = chord length).
    function joinCurve(p0, d0, p1, d1) {
        var chord = sub(p1, p0);
        var L = len3(chord);
        var m0 = (d0 && scaleTo(d0, L)) || chord;
        var m1 = (d1 && scaleTo(d1, L)) || chord;
        return { p0: vec(p0), m0: m0, p1: vec(p1), m1: m1 };
    }

    // Geometry record: curve + cumulative arc length table + bounding box (for fast snapping).
    function makeGeom(g, spline, key) {
        var chord = len3(sub(g.p1, g.p0));
        var n = Math.max(8, Math.min(64, Math.ceil(chord / 500)));
        var cum = [0], prev = curveAt(g, 0);
        var minX = prev.x, maxX = prev.x, minY = prev.y, maxY = prev.y;
        for (var i = 1; i <= n; i++) {
            var p = curveAt(g, i / n);
            cum.push(cum[i - 1] + len3(sub(p, prev)));
            if (p.x < minX) minX = p.x;
            if (p.x > maxX) maxX = p.x;
            if (p.y < minY) minY = p.y;
            if (p.y > maxY) maxY = p.y;
            prev = p;
        }
        return { g: g, spline: spline, key: key, n: n, cum: cum, len: cum[n], bbox: [minX, minY, maxX, maxY] };
    }
    // Arc length from t=0 to t on a geometry (linear inside the sample table).
    function arcTo(geo, t) {
        if (t <= 0) return 0;
        if (t >= 1) return geo.len;
        var f = t * geo.n, i = Math.floor(f);
        return geo.cum[i] + (geo.cum[i + 1] - geo.cum[i]) * (f - i);
    }
    function arcBetween(geo, a, b) { return Math.abs(arcTo(geo, b) - arcTo(geo, a)); }

    function closestOnGeom(geo, x, y) {
        var g = geo.g, n = Math.max(16, geo.n * 2), best = 0, bestD = Infinity, i, t, p, d;
        for (i = 0; i <= n; i++) {
            t = i / n; p = curveAt(g, t);
            d = (p.x - x) * (p.x - x) + (p.y - y) * (p.y - y);
            if (d < bestD) { bestD = d; best = t; }
        }
        var step = 1 / n;
        for (var k = 0; k < 14; k++) {
            step /= 2;
            for (var s = -1; s <= 1; s += 2) {
                t = best + s * step;
                if (t < 0 || t > 1) continue;
                p = curveAt(g, t);
                d = (p.x - x) * (p.x - x) + (p.y - y) * (p.y - y);
                if (d < bestD) { bestD = d; best = t; }
            }
        }
        return { t: best, dist: Math.sqrt(bestD) };
    }
    function bboxDist(b, x, y) {
        var dx = x < b[0] ? b[0] - x : (x > b[2] ? x - b[2] : 0);
        var dy = y < b[1] ? b[1] - y : (y > b[3] ? y - b[3] : 0);
        return Math.sqrt(dx * dx + dy * dy);
    }

    // ---- Graph -----------------------------------------------------------------------------------
    function isCrossingTrack(t) {
        return /cross/i.test(String(t["class"] || "")) || String(t.type || "") === "Crossing";
    }
    function trackKind(t) {
        if (isCrossingTrack(t)) return "crossing";
        if (t.switch) return "switch";
        return "track";
    }
    function legState(key) { return LEG_KEYS.indexOf(key); }  // end1 -> 0, end2 -> 1, end3 -> 2

    // Build the drivable graph from a world_tracks.json document (or its tracks array).
    // Ballast pieces are cosmetic duplicates and are skipped. A port is one connection end of a spline
    // (start1 / end1 / end2 / end3). Traversals list which port pairs a train can drive through:
    //   track:    start1 <-> end1
    //   switch:   toe (start1) -> any connected leg, and a leg -> toe only (no U-turn through the frog);
    //             each switch traversal needs SwitchState = leg index (end1 = 0, end2 = 1, end3 = 2)
    //   crossing: start1 <-> end1 and end2 <-> end3 (straight over; never operable)
    function buildGraph(doc) {
        var t0 = Date.now();
        var list = Array.isArray(doc) ? doc : ((doc && doc.tracks) || []);
        var splines = [], byId = {};
        list.forEach(function (t) {
            if (!t || t.id == null || !isPt(t.start) || !isPt(t.end)) return;
            if (String(t.type || "") === "Ballast") return;
            var id = String(t.id);
            if (byId[id] != null) return;
            byId[id] = splines.length;
            splines.push({ id: id, t: t, kind: trackKind(t), conn: t.connections || {}, ports: {}, geoms: [], trav: [] });
        });
        var geoms = [];
        function addGeom(s, g, key) {
            var geo = makeGeom(g, s.index, key);
            geo.index = geoms.length;
            geoms.push(geo);
            s.geoms.push(geo.index);
            return geo;
        }
        splines.forEach(function (s, i) { s.index = i; });

        // Which port of neighbour n links back to spline s (by its connection list, else geometry).
        function backKey(n, sId, nearPt) {
            var keys = Object.keys(n.conn), found = null;
            for (var k = 0; k < keys.length; k++) if (n.conn[keys[k]] != null && String(n.conn[keys[k]]) === sId) { found = keys[k]; break; }
            if (found) return found;
            if (!nearPt) return null;
            var ds = len3(sub(nearPt, n.t.start)), de = len3(sub(nearPt, n.t.end));
            return ds <= de ? "start1" : "end1";
        }
        // Switch blueprint geometry (measured on every switch in Lake Valley): toe at start, end1 = spline end;
        // right-hand: end2 = diverging leg 1863 cm along, 185 cm to the right; left-hand: end2 = through, 1879 cm along.
        function legLocal(s, key) {
            var c = trackCurve(s.t), f = scaleTo({ x: c.m0.x, y: c.m0.y, z: 0 }, 1);
            if (!f || key === "end1") return vec(s.t.end);
            var kind = /left/i.test(String(s.t["class"] || "")) ? "left" : "right";
            var along = kind === "left" ? 1879 : 1863, lat = kind === "left" ? 0 : 185;
            var st = vec(s.t.start);
            // "lat" is measured to the +90 degree side of the facing in game x/y (the side the right-hand legs leave on)
            return { x: st.x + f.x * along - f.y * lat, y: st.y + f.y * along + f.x * lat, z: st.z };
        }
        // Where neighbour n's port "key" sits.
        function portPos(n, key) {
            if (key === "start1") return vec(n.t.start);
            if (n.kind === "track" || key === "end1") return vec(n.t.end);
            if (n.kind === "switch") return legLocal(n, key);
            return vec(n.t.end);
        }
        // Direction a train leaves neighbour n's port "key" heading into n (away from the joint), or null.
        function intoDir(n, key) {
            var c = trackCurve(n.t);
            if (key === "start1") return c.m0;
            if (n.kind === "track" || key === "end1") return neg(c.m1);
            return null;
        }

        // Ports
        splines.forEach(function (s) {
            var keys = s.kind === "track" ? ["start1", "end1"] : ["start1"].concat(LEG_KEYS);
            keys.forEach(function (key) {
                var other = s.conn[key] != null ? byId[String(s.conn[key])] : null;
                var connected = other != null;
                if (s.kind !== "track" && key !== "start1" && key !== "end1" && !connected) return;
                var pos = key === "start1" ? vec(s.t.start) : vec(s.t.end);
                var link = null;
                if (connected) {
                    var n = splines[other];
                    var bk = backKey(n, s.id, pos);
                    if (bk) link = { spline: other, key: bk };
                    if (s.kind === "switch" && key !== "start1" && key !== "end1") {
                        // Branch leg end: the neighbour's joint when it is a plain end, else the blueprint offset.
                        pos = bk && (n.kind === "track" || bk === "start1" || bk === "end1") ? portPos(n, bk) : legLocal(s, key);
                    } else if (s.kind === "crossing" && key !== "start1" && key !== "end1" && bk) {
                        pos = portPos(n, bk);
                    }
                }
                s.ports[key] = { key: key, pos: pos, link: link };
            });
        });

        // Geometries and traversals
        splines.forEach(function (s) {
            var tr = s.t;
            if (s.kind === "track") {
                var geo = addGeom(s, trackCurve(tr), "main");
                s.trav.push({ from: "start1", to: "end1", geom: geo.index, rev: false, req: null });
                s.trav.push({ from: "end1", to: "start1", geom: geo.index, rev: true, req: null });
                return;
            }
            var main = trackCurve(tr);
            if (s.kind === "crossing") {
                var ga = addGeom(s, main, "a");
                s.trav.push({ from: "start1", to: "end1", geom: ga.index, rev: false, req: null });
                s.trav.push({ from: "end1", to: "start1", geom: ga.index, rev: true, req: null });
                if (s.ports.end2 && s.ports.end3) {
                    var pa = s.ports.end2, pb = s.ports.end3;
                    var ia = pa.link ? intoDir(splines[pa.link.spline], pa.link.key) : null;
                    var ib = pb.link ? intoDir(splines[pb.link.spline], pb.link.key) : null;
                    var da = ia ? neg(ia) : sub(pb.pos, pa.pos);
                    var db = ib || sub(pb.pos, pa.pos);
                    var gb = addGeom(s, joinCurve(pa.pos, da, pb.pos, db), "b");
                    s.trav.push({ from: "end2", to: "end3", geom: gb.index, rev: false, req: null });
                    s.trav.push({ from: "end3", to: "end2", geom: gb.index, rev: true, req: null });
                }
                return;
            }
            // Switch: the exported spline is one leg; the others are rebuilt from the toe (start point and
            // start tangent) to the connected track's end, arriving along that track's own direction.
            s.legs = {};
            LEG_KEYS.forEach(function (key) {
                var p = s.ports[key];
                if (!p) return;
                var g;
                if (len3(sub(p.pos, main.p1)) < 60) g = main;
                else {
                    var arrive = p.link ? intoDir(splines[p.link.spline], p.link.key) : null;
                    if (!arrive && p.link) arrive = sub(splines[p.link.spline].t.start, main.p0);  // leg to leg (crossover)
                    g = joinCurve(main.p0, main.m0, p.pos, arrive);
                }
                var geo = addGeom(s, g, key);
                s.legs[key] = geo.index;
                s.trav.push({ from: "start1", to: key, geom: geo.index, rev: false, req: legState(key) });
                s.trav.push({ from: key, to: "start1", geom: geo.index, rev: true, req: legState(key) });
            });
        });

        // Port index for Dijkstra
        var ports = [];
        splines.forEach(function (s) {
            Object.keys(s.ports).forEach(function (key) {
                s.ports[key].index = ports.length;
                ports.push({ spline: s.index, key: key });
            });
        });
        return { splines: splines, byId: byId, geoms: geoms, ports: ports, buildMs: Date.now() - t0 };
    }

    // ---- Snapping --------------------------------------------------------------------------------
    // Nearest drivable geometry to (x, y). opts.maxDist (cm) limits the search; opts.stateOf(splineId)
    // lets a switch near its toe prefer the leg it is currently set to (both legs overlap there).
    function snap(graph, x, y, opts) {
        opts = opts || {};
        var maxDist = opts.maxDist == null ? Infinity : opts.maxDist;
        var best = null, cands = [];
        for (var i = 0; i < graph.geoms.length; i++) {
            var geo = graph.geoms[i];
            var bd = bboxDist(geo.bbox, x, y);
            if (bd > maxDist || (best && bd > best.dist + 100)) continue;
            var c = closestOnGeom(geo, x, y);
            if (c.dist > maxDist) continue;
            var hit = { geom: i, spline: geo.spline, key: geo.key, t: c.t, dist: c.dist };
            cands.push(hit);
            if (!best || c.dist < best.dist) best = hit;
        }
        if (!best) return null;
        var s = graph.splines[best.spline];
        if (s.kind === "switch" && opts.stateOf) {
            var st = opts.stateOf(s.id);
            var want = st != null ? LEG_KEYS[st] : null;
            if (want && best.key !== want) {
                for (var j = 0; j < cands.length; j++) {
                    var c2 = cands[j];
                    if (c2.spline === best.spline && c2.key === want && c2.dist - best.dist < 100) { best = c2; break; }
                }
            }
        }
        var p = curveAt(graph.geoms[best.geom].g, best.t);
        best.x = p.x; best.y = p.y; best.z = p.z;
        best.id = s.id;
        best.kind = s.kind;
        return best;
    }

    // Unit horizontal tangent of a snapped spot, along increasing t.
    function tangentAt(graph, spot) {
        var d = curveD(graph.geoms[spot.geom].g, spot.t);
        var h = Math.sqrt(d.x * d.x + d.y * d.y);
        return h > 1e-9 ? { x: d.x / h, y: d.y / h } : { x: 0, y: 0 };
    }

    // Exits from a snapped spot moving along +t (dir = 1) or -t (dir = -1) of its geometry.
    // Each exit: { port (key), cost (cm), req (switch state or null), ta, tb }.
    function spotExits(graph, spot, dir) {
        var s = graph.splines[spot.spline], geo = graph.geoms[spot.geom], key = spot.key;
        var fwd = dir >= 0;
        var cost = fwd ? geo.len - arcTo(geo, spot.t) : arcTo(geo, spot.t);
        var tb = fwd ? 1 : 0;
        if (s.kind === "track") return [{ port: fwd ? "end1" : "start1", cost: cost, req: null, ta: spot.t, tb: tb }];
        if (s.kind === "crossing") {
            if (key === "b") return [{ port: fwd ? "end3" : "end2", cost: cost, req: null, ta: spot.t, tb: tb }];
            return [{ port: fwd ? "end1" : "start1", cost: cost, req: null, ta: spot.t, tb: tb }];
        }
        return [{ port: fwd ? key : "start1", cost: cost, req: legState(key), ta: spot.t, tb: tb }];
    }

    // Ways to finish on the destination spot when arriving through a given port of its spline.
    function spotEntry(graph, spot, port) {
        var s = graph.splines[spot.spline], geo = graph.geoms[spot.geom], key = spot.key;
        var fromStart = arcTo(geo, spot.t), toEnd = geo.len - fromStart;
        if (s.kind === "track") {
            if (port === "start1") return { cost: fromStart, req: null, ta: 0, tb: spot.t };
            if (port === "end1") return { cost: toEnd, req: null, ta: 1, tb: spot.t };
            return null;
        }
        if (s.kind === "crossing") {
            var a = key === "b" ? "end2" : "start1", b = key === "b" ? "end3" : "end1";
            if (port === a) return { cost: fromStart, req: null, ta: 0, tb: spot.t };
            if (port === b) return { cost: toEnd, req: null, ta: 1, tb: spot.t };
            return null;
        }
        // switch leg: from the toe, or back from that same leg (never across the frog from another leg)
        if (port === "start1") return { cost: fromStart, req: legState(key), ta: 0, tb: spot.t };
        if (port === key) return { cost: toEnd, req: legState(key), ta: 1, tb: spot.t };
        return null;
    }

    // ---- Dijkstra --------------------------------------------------------------------------------
    function Heap() { this.a = []; }
    Heap.prototype.push = function (k, v) {
        var a = this.a; a.push([k, v]);
        var i = a.length - 1;
        while (i > 0) { var p = (i - 1) >> 1; if (a[p][0] <= a[i][0]) break; var tmp = a[p]; a[p] = a[i]; a[i] = tmp; i = p; }
    };
    Heap.prototype.pop = function () {
        var a = this.a, top = a[0], last = a.pop();
        if (a.length) {
            a[0] = last;
            var i = 0;
            for (;;) {
                var l = 2 * i + 1, r = l + 1, m = i;
                if (l < a.length && a[l][0] < a[m][0]) m = l;
                if (r < a.length && a[r][0] < a[m][0]) m = r;
                if (m === i) break;
                var t = a[m]; a[m] = a[i]; a[i] = t; i = m;
            }
        }
        return top;
    };
    Heap.prototype.size = function () { return this.a.length; };

    // Shortest drivable path from start (snapped spot + dir: +1 along +t, -1 along -t) to dest (snapped spot).
    // Returns null when unreachable, else { length (cm), segments: [...], switches: [...] }.
    // Segment: { spline, id, kind, geom, ta, tb, length, req (switch state or null), from, to }.
    function findPath(graph, start, dest) {
        var t0 = Date.now();
        var P = graph.ports.length;
        var dist = new Float64Array(P), prev = new Int32Array(P), prevTrav = new Array(P), startExit = new Array(P);
        for (var i = 0; i < P; i++) { dist[i] = Infinity; prev[i] = -2; }
        var heap = new Heap();
        var best = null;
        var sS = graph.splines[start.spline];

        // Same piece, destination ahead
        if (start.spline === dest.spline && start.geom === dest.geom) {
            var ahead = start.dir >= 0 ? dest.t >= start.t : dest.t <= start.t;
            var arr0 = start.dir >= 0 ? 1 : -1;
            if (ahead && (dest.dir == null || dest.dir === arr0)) best = { cost: arcBetween(graph.geoms[start.geom], start.t, dest.t), direct: true };
        }
        spotExits(graph, start, start.dir).forEach(function (ex) {
            var p = sS.ports[ex.port];
            if (!p) return;
            if (ex.cost < dist[p.index]) {
                dist[p.index] = ex.cost; prev[p.index] = -1; startExit[p.index] = ex;
                heap.push(ex.cost, p.index);
            }
        });
        var finalPort = -1, finalEntry = null, visited = 0;
        while (heap.size()) {
            var top = heap.pop(), d = top[0], pi = top[1];
            if (d > dist[pi]) continue;
            if (best && d >= best.cost) break;
            visited++;
            var port = graph.ports[pi];
            var pr = graph.splines[port.spline].ports[port.key];
            if (!pr.link) continue;
            var n = graph.splines[pr.link.spline], q = pr.link.key;
            if (n.index === dest.spline) {
                var en = spotEntry(graph, dest, q);
                if (en && dest.dir != null) {
                    var ad = en.tb >= en.ta ? 1 : -1;
                    if (ad !== dest.dir) en = null;
                }
                if (en && (!best || d + en.cost < best.cost)) { best = { cost: d + en.cost }; finalPort = pi; finalEntry = en; }
            }
            for (var k = 0; k < n.trav.length; k++) {
                var tv = n.trav[k];
                if (tv.from !== q) continue;
                var out = n.ports[tv.to];
                if (!out) continue;
                var nd = d + graph.geoms[tv.geom].len;
                if (nd < dist[out.index]) {
                    dist[out.index] = nd; prev[out.index] = pi; prevTrav[out.index] = tv;
                    heap.push(nd, out.index);
                }
            }
        }
        if (!best) return null;
        var segments = [];
        function seg(spline, geom, ta, tb, req, from, to) {
            var s = graph.splines[spline], geo = graph.geoms[geom];
            segments.push({ spline: spline, id: s.id, kind: s.kind, geom: geom, ta: ta, tb: tb, length: arcBetween(geo, ta, tb), req: req, from: from, to: to });
        }
        if (best.direct) {
            seg(start.spline, start.geom, start.t, dest.t, sS.kind === "switch" ? legState(start.key) : null, null, null);
        } else {
            var chain = [], cur = finalPort;
            while (cur >= 0) { chain.push(cur); cur = prev[cur]; }
            chain.reverse();
            var first = startExit[chain[0]];
            seg(start.spline, start.geom, first.ta, first.tb, first.req, null, first.port);
            for (var c = 1; c < chain.length; c++) {
                var tv2 = prevTrav[chain[c]], sp = graph.ports[chain[c]].spline;
                seg(sp, tv2.geom, tv2.rev ? 1 : 0, tv2.rev ? 0 : 1, tv2.req, tv2.from, tv2.to);
            }
            var lastPort = graph.ports[finalPort];
            var lk = graph.splines[lastPort.spline].ports[lastPort.key].link;
            seg(dest.spline, dest.geom, finalEntry.ta, finalEntry.tb, finalEntry.req, lk.key, null);
        }
        var total = 0;
        segments.forEach(function (s) { total += s.length; });
        return { length: total, segments: segments, switches: pathSwitches(graph, segments), visited: visited, ms: Date.now() - t0 };
    }

    // Switches the path drives through, in path order, with the state each needs.
    function pathSwitches(graph, segments) {
        var out = [];
        segments.forEach(function (s, i) {
            if (s.kind !== "switch" || s.req == null || s.req < 0) return;
            var sp = graph.splines[s.spline];
            var toe = sp.ports.start1 ? sp.ports.start1.pos : vec(sp.t.start);
            var facing = s.from === "start1" || (s.from == null && s.ta < s.tb);
            // XZX-45: footprint (toe, then each leg end) for the game-side occupancy check
            var fp = [toe.x, toe.y];
            LEG_KEYS.forEach(function (k) { if (sp.ports[k] && sp.ports[k].pos) fp.push(sp.ports[k].pos.x, sp.ports[k].pos.y); });
            out.push({ id: sp.id, required: s.req, segment: i, x: toe.x, y: toe.y, z: toe.z, facing: facing, cls: sp.t["class"] || "", fp: fp });
        });
        return out;
    }

    // Heading of `from` on snapped spot s0: +1 along +t, -1 along -t, or null when no heading is known.
    function headingDir(graph, s0, from) {
        if (!(from && (from.hx || from.hy))) return null;
        var tg = tangentAt(graph, s0);
        var dot = tg.x * (from.hx || 0) + tg.y * (from.hy || 0);
        return dot >= 0 ? 1 : -1;
    }

    // Consecutive segments of one driving leg must meet, keep a consistent travel direction, and never
    // reverse ~180° on a joint (that would be a mid-leg U-turn the train cannot drive).
    function segsContinuous(graph, segments) {
        var segs = segments || [];
        for (var i = 1; i < segs.length; i++) {
            var a = segs[i - 1], b = segs[i];
            if (!a || !b || a.geom == null || b.geom == null) return false;
            var ga = graph.geoms[a.geom], gb = graph.geoms[b.geom];
            if (!ga || !gb) return false;
            var pa = curveAt(ga.g, a.tb), pb = curveAt(gb.g, b.ta);
            // Snapshot joints can sit a few metres apart; a disconnected stitch jumps much farther.
            if (Math.hypot(pa.x - pb.x, pa.y - pb.y) > 5000) return false;
            if (a.length < 1 || b.length < 1) continue;
            var da = curveD(ga.g, a.tb), db = curveD(gb.g, b.ta);
            if (a.tb < a.ta) { da = neg(da); }
            if (b.tb < b.ta) { db = neg(db); }
            var la = Math.hypot(da.x, da.y), lb = Math.hypot(db.x, db.y);
            if (!(la > 1e-9) || !(lb > 1e-9)) continue;
            var dot = (da.x / la) * (db.x / lb) + (da.y / la) * (db.y / lb);
            if (dot < -0.5) return false;   // more than 120°: a reversal, not a curve or a square corner
        }
        return true;
    }
    function pathContinuous(graph, path) {
        return !!(path && path.segments && path.segments.length && segsContinuous(graph, path.segments));
    }

    // Route from a train: heading out first (keep the lead engine in front, including a loop or wye),
    // then (if opts.allowReverse) backing up only when no forward route exists. Flip direction is
    // applied by the caller (route from the other end). Ties and unknown heading keep heading out.
    // from: { x, y, hx, hy } position plus heading vector (world xy); dest: { x, y } or a snapped spot.
    function routeFrom(graph, from, dest, opts) {
        opts = opts || {};
        var t0 = Date.now();
        var snapOpts = { maxDist: opts.maxSnap == null ? 3000 : opts.maxSnap, stateOf: opts.stateOf };
        var s0 = snap(graph, from.x, from.y, snapOpts);
        if (!s0) return { error: "no track near the train" };
        var d0 = dest.geom != null ? dest : snap(graph, dest.x, dest.y, { maxDist: opts.maxDestSnap == null ? 20000 : opts.maxDestSnap, stateOf: opts.stateOf });
        if (!d0) return { error: "no track near the destination" };
        var found = null;
        var fwdDir = headingDir(graph, s0, from);
        if (fwdDir == null) {
            var either = [1, -1];
            for (var e = 0; e < either.length; e++) {
                var pe = findPath(graph, { geom: s0.geom, spline: s0.spline, key: s0.key, t: s0.t, dir: either[e] }, d0);
                if (pe && pathContinuous(graph, pe) && (!found || pe.length < found.length)) { found = pe; found.reversed = false; }
            }
        } else {
            var fwd = findPath(graph, { geom: s0.geom, spline: s0.spline, key: s0.key, t: s0.t, dir: fwdDir }, d0);
            if (fwd && pathContinuous(graph, fwd)) { found = fwd; found.reversed = false; }
            else if (opts.allowReverse) {
                var rev = findPath(graph, { geom: s0.geom, spline: s0.spline, key: s0.key, t: s0.t, dir: -fwdDir }, d0);
                if (rev && pathContinuous(graph, rev)) { found = rev; found.reversed = true; }
            }
        }
        if (!found) return { error: "no drivable route from the train to there", start: s0, dest: d0 };
        found.start = s0; found.dest = d0; found.ms = Date.now() - t0;
        return found;
    }

    // Arrival direction of a path: +1 along +t of the last segment, -1 along -t.
    function arriveDir(path) {
        var segs = path && path.segments;
        if (!segs || !segs.length) return 1;
        var last = segs[segs.length - 1];
        return last.tb >= last.ta ? 1 : -1;
    }
    function startDirOf(path) {
        var segs = path && path.segments;
        if (!segs || !segs.length) return 1;
        var first = segs[0];
        return first.tb >= first.ta ? 1 : -1;
    }
    function headingOf(graph, spot, dir) {
        var tg = tangentAt(graph, spot);
        var d = dir >= 0 ? 1 : -1;
        return { x: tg.x * d, y: tg.y * d };
    }
    function copySpot(spot, dir) {
        var o = { geom: spot.geom, spline: spot.spline, key: spot.key, t: spot.t,
            x: spot.x, y: spot.y, z: spot.z, id: spot.id, kind: spot.kind };
        if (dir != null) o.dir = dir;
        else if (spot.dir != null) o.dir = spot.dir;
        return o;
    }

    // Concatenate hop paths into one path (segment / switch indices remapped).
    function concatPaths(paths) {
        var segments = [], switches = [], length = 0, visited = 0;
        (paths || []).forEach(function (p) {
            if (!p || !p.segments) return;
            var off = segments.length;
            p.segments.forEach(function (s) { segments.push(s); });
            (p.switches || []).forEach(function (sw) {
                switches.push({ id: sw.id, required: sw.required, segment: sw.segment + off,
                    x: sw.x, y: sw.y, z: sw.z, facing: sw.facing, cls: sw.cls, fp: sw.fp });
            });
            length += p.length || 0;
            visited += p.visited || 0;
        });
        return { length: length, segments: segments, switches: switches, visited: visited };
    }

    // Spot `backCm` before the end of a path, heading the opposite way (the new leading end after a reverse).
    function walkBackFromEnd(graph, path, backCm) {
        var segs = (path && path.segments) || [];
        if (!segs.length) return null;
        var left = Math.max(0, backCm || 0);
        for (var i = segs.length - 1; i >= 0; i--) {
            var s = segs[i];
            var geo = graph.geoms[s.geom];
            var dir = s.tb >= s.ta ? 1 : -1;
            if (s.length + 1e-6 >= left) {
                var arcTb = arcTo(geo, s.tb);
                var arc = dir > 0 ? arcTb - left : arcTb + left;
                var t = tAtArc(geo, Math.max(0, Math.min(geo.len, arc)));
                var p = curveAt(geo.g, t);
                var sp = graph.splines[s.spline];
                return { geom: s.geom, spline: s.spline, key: geo.key, t: t, dir: -dir,
                    x: p.x, y: p.y, z: p.z, id: sp.id, kind: sp.kind };
            }
            left -= s.length;
        }
        var first = segs[0], geo0 = graph.geoms[first.geom], sp0 = graph.splines[first.spline];
        var p0 = curveAt(geo0.g, first.ta);
        var d0 = first.tb >= first.ta ? 1 : -1;
        return { geom: first.geom, spline: first.spline, key: geo0.key, t: first.ta, dir: -d0,
            x: p0.x, y: p0.y, z: p0.z, id: sp0.id, kind: sp0.kind };
    }

    // Shortest path from a spot heading `dir` to dest, optionally forcing dest.dir.
    function pathFrom(graph, spot, dir, dest, destDir) {
        var d = copySpot(dest, destDir);
        return findPath(graph, { geom: spot.geom, spline: spot.spline, key: spot.key, t: spot.t, dir: dir >= 0 ? 1 : -1 }, d);
    }

    // Route start -> hops[0] -> ... -> hops[n-1], carrying arrival direction across pass-through hops.
    // hops: [{ spot, destDir? }]. Start direction is fixed for the whole chain (no mid-leg reverse).
    // If a hop can be entered either way, both arrival orientations are tried and the one that lets
    // the rest of the chain succeed (then the shorter total) wins.
    function chainHops(graph, startSpot, startDir, hops) {
        if (!hops.length) return { length: 0, segments: [], switches: [], arrive: startDir };
        function rec(i, spot, dir, accPaths, accLen) {
            var hop = hops[i];
            var last = i === hops.length - 1;
            var tryDirs = hop.destDir != null ? [hop.destDir] : [null, 1, -1];
            var best = null;
            for (var k = 0; k < tryDirs.length; k++) {
                var path = pathFrom(graph, spot, dir, hop.spot, tryDirs[k]);
                if (!path || !pathContinuous(graph, path)) continue;
                var ad = arriveDir(path);
                if (last) {
                    var tot = accLen + path.length;
                    if (!best || tot < best.length) best = { paths: accPaths.concat([path]), length: tot, arrive: ad, last: path };
                    continue;
                }
                var rest = rec(i + 1, hop.spot, ad, accPaths.concat([path]), accLen + path.length);
                if (rest && (!best || rest.length < best.length)) best = rest;
            }
            return best;
        }
        var dirs = startDir != null ? [startDir] : [1, -1];
        var found = null;
        for (var d = 0; d < dirs.length; d++) {
            var r = rec(0, startSpot, dirs[d], [], 0);
            if (r && (!found || r.length < found.length)) found = r;
        }
        if (!found) return null;
        var joined = concatPaths(found.paths);
        if (!pathContinuous(graph, joined)) return null;
        joined.arrive = found.arrive;
        joined.paths = found.paths;
        return joined;
    }

    // First driving leg: heading out through every hop, then (if allowReverse) backing up only when
    // no forward chain exists. Does not flip start direction just to arrive at a waypoint the other way.
    function chainFromTrain(graph, s0, from, hops, opts) {
        var fwdDir = headingDir(graph, s0, from);
        function tryDir(dir, reversed) {
            var chained = chainHops(graph, s0, dir, hops);
            if (!chained) return null;
            chained.reversed = !!reversed;
            return chained;
        }
        if (fwdDir == null) {
            var a = tryDir(1, false), b = tryDir(-1, false);
            if (a && b) return a.length <= b.length ? a : b;
            return a || b;
        }
        var fwd = tryDir(fwdDir, false);
        if (fwd) return fwd;
        if (opts && opts.allowReverse) return tryDir(-fwdDir, true);
        return null;
    }

    // Route via waypoints. opts.waypoints: [{ x, y, reverse, spot?, label?, snapCm? }, ...]
    // Pass-through waypoints steer the path and keep the arrival direction. The first leg heads out
    // whenever a forward chain exists (same rule as routeFrom). A stop-and-reverse waypoint ends a
    // driving leg; the next leg starts from the other end of the consist (opts.trainCm back along
    // the arrival path) heading the opposite way.
    // Returns the same shape as routeFrom, plus legs[] (one per driving leg) and waypoints[].
    function routeVia(graph, from, dest, opts) {
        opts = opts || {};
        var wps = opts.waypoints || [];
        if (!wps.length) {
            var plain = routeFrom(graph, from, dest, opts);
            if (!plain.error) {
                plain.legs = [{ segments: plain.segments, switches: plain.switches, length: plain.length,
                    reversed: !!plain.reversed, start: plain.start, dest: plain.dest, reverseAfter: false }];
                plain.waypoints = [];
            }
            return plain;
        }
        var t0 = Date.now();
        var snapOpts = { maxDist: opts.maxSnap == null ? 3000 : opts.maxSnap, stateOf: opts.stateOf };
        var s0 = snap(graph, from.x, from.y, snapOpts);
        if (!s0) return { error: "no track near the train" };
        var d0 = dest.geom != null ? dest : snap(graph, dest.x, dest.y, { maxDist: opts.maxDestSnap == null ? 20000 : opts.maxDestSnap, stateOf: opts.stateOf });
        if (!d0) return { error: "no track near the destination" };
        var snapped = [];
        for (var wi = 0; wi < wps.length; wi++) {
            var w = wps[wi] || {};
            var ws = w.spot && w.spot.geom != null ? w.spot : snap(graph, w.x, w.y, { maxDist: w.snapCm || opts.maxDestSnap || 20000, stateOf: opts.stateOf });
            if (!ws) return { error: "no track near waypoint " + (wi + 1) };
            snapped.push({ x: w.x, y: w.y, label: w.label || ("Waypoint " + (wi + 1)), reverse: !!w.reverse, spot: ws, snapCm: w.snapCm });
        }
        var trainCm = opts.trainCm > 0 ? opts.trainCm : 0;

        // Driving legs: split after each stop-and-reverse waypoint. Pass-through waypoints stay inside a leg.
        var groups = [];
        var cur = [];
        snapped.forEach(function (wp, idx) {
            cur.push({ wp: wp, idx: idx });
            if (wp.reverse) { groups.push(cur); cur = []; }
        });
        groups.push(cur.concat([{ dest: true }]));

        var legs = [];
        var fromSpot = s0;
        var fromHead = { x: from.x, y: from.y, hx: from.hx, hy: from.hy };
        var firstReversed = false;

        for (var gi = 0; gi < groups.length; gi++) {
            var group = groups[gi];
            var hops = [];
            group.forEach(function (g) {
                if (g.dest) hops.push({ spot: d0 });
                else hops.push({ spot: g.wp.spot });
            });
            var joined = null;
            if (gi === 0) {
                // Whole first leg is one chain: heading out first, backing only when no forward chain exists.
                joined = chainFromTrain(graph, s0, fromHead, hops, opts);
                if (!joined) {
                    return { error: hops.length === 1 && group[0].dest ? "no drivable route from the train to there" : "no drivable route through the waypoints",
                        start: s0, dest: d0 };
                }
                firstReversed = !!joined.reversed;
            } else {
                var chained = chainHops(graph, fromSpot, fromSpot.dir, hops);
                if (!chained) return { error: "no drivable route after reversing at waypoint", start: s0, dest: d0 };
                joined = chained;
                joined.reversed = false;
            }
            if (!segsContinuous(graph, joined.segments)) {
                return { error: "route is not continuous through the waypoints", start: s0, dest: d0 };
            }
            var lastWp = null;
            for (var gj = group.length - 1; gj >= 0; gj--) if (!group[gj].dest) { lastWp = group[gj]; break; }
            var reverseAfter = !!(lastWp && lastWp.wp.reverse);
            legs.push({
                segments: joined.segments, switches: joined.switches, length: joined.length,
                reversed: !!joined.reversed, start: gi === 0 ? s0 : fromSpot,
                dest: reverseAfter ? lastWp.wp.spot : d0,
                reverseAfter: reverseAfter, arrive: joined.arrive, waypointIndex: lastWp ? lastWp.idx : null
            });
            if (reverseAfter) {
                fromSpot = walkBackFromEnd(graph, joined, trainCm);
                if (!fromSpot) return { error: "could not place the train after reversing", start: s0, dest: d0 };
            }
        }

        var all = concatPaths(legs);
        all.start = s0;
        all.dest = d0;
        all.reversed = firstReversed;
        all.legs = legs;
        all.waypoints = snapped;
        all.ms = Date.now() - t0;
        return all;
    }

    // ---- XZX-46: walk the track from a spot, following the switches as they are set now ----------
    // t on a geometry at arc length a (inverse of arcTo, linear inside the sample table).
    function tAtArc(geo, a) {
        if (a <= 0) return 0;
        if (a >= geo.len) return 1;
        for (var i = 0; i < geo.n; i++) {
            if (geo.cum[i + 1] >= a) {
                var seg = geo.cum[i + 1] - geo.cum[i];
                return (i + (seg > 0 ? (a - geo.cum[i]) / seg : 0)) / geo.n;
            }
        }
        return 1;
    }
    // spot: a snapped spot; dir: +1 along +t, -1 along -t; maxCm: how far to walk. A facing switch is taken on
    // the leg it is set to (stateOf(id); end1 when unknown); from a leg the walk goes on through the toe.
    // With target (a snapped spot) the walk stops where the target lies ahead.
    // -> { length (cm), hit, deadEnd, end: { geom, spline, key, t, dir, x, y, z, id, kind }, ids: [spline ids] }
    function walkFrom(graph, spot, dir, maxCm, stateOf, target) {
        var cur = { geom: spot.geom, spline: spot.spline, key: spot.key, t: spot.t };
        var d = dir >= 0 ? 1 : -1, acc = 0, ids = [], segs = [];
        // XZX-48: the pieces walked, in the findPath segment shape (for curve / grade profiles)
        function seg(tb, len) {
            var sp = graph.splines[cur.spline];
            segs.push({ spline: cur.spline, id: sp.id, kind: sp.kind, geom: cur.geom, ta: cur.t, tb: tb, length: len });
        }
        function endAt(t) {
            var p = curveAt(graph.geoms[cur.geom].g, t), sp = graph.splines[cur.spline];
            return { geom: cur.geom, spline: cur.spline, key: cur.key, t: t, dir: d, x: p.x, y: p.y, z: p.z, id: sp.id, kind: sp.kind };
        }
        for (var guard = 0; guard < 500; guard++) {
            var geo = graph.geoms[cur.geom], s = graph.splines[cur.spline];
            if (ids[ids.length - 1] !== s.id) ids.push(s.id);
            var a0 = arcTo(geo, cur.t);
            if (target) {
                var tt = null;
                if (target.geom === cur.geom) tt = target.t;
                else if (target.spline === cur.spline && target.x != null) {
                    var c = closestOnGeom(geo, target.x, target.y);   // the other leg of the same switch (they overlap)
                    if (c.dist < 60) tt = c.t;
                }
                if (tt != null && (d > 0 ? tt >= cur.t - 1e-9 : tt <= cur.t + 1e-9)) {
                    var L = Math.abs(arcTo(geo, tt) - a0);
                    if (acc + L <= maxCm) { seg(tt, L); return { length: acc + L, hit: true, end: endAt(tt), ids: ids, segments: segs }; }
                }
            }
            var rem = d > 0 ? geo.len - a0 : a0;
            if (acc + rem >= maxCm) {
                var want = d > 0 ? a0 + (maxCm - acc) : a0 - (maxCm - acc), tw = tAtArc(geo, want);
                seg(tw, maxCm - acc);
                return { length: maxCm, hit: false, end: endAt(tw), ids: ids, segments: segs };
            }
            acc += rem;
            seg(d > 0 ? 1 : 0, rem);
            var ex = spotExits(graph, cur, d)[0];
            var pr = ex ? s.ports[ex.port] : null;
            if (!pr || !pr.link) return { length: acc, hit: false, deadEnd: true, end: endAt(d > 0 ? 1 : 0), ids: ids, segments: segs };
            var n = graph.splines[pr.link.spline], q = pr.link.key, cands = [], k;
            for (k = 0; k < n.trav.length; k++) if (n.trav[k].from === q) cands.push(n.trav[k]);
            if (!cands.length) return { length: acc, hit: false, deadEnd: true, end: endAt(d > 0 ? 1 : 0), ids: ids, segments: segs };
            var pick = null;
            if (n.kind === "switch" && q === "start1") {
                var st = stateOf ? stateOf(n.id) : null;
                for (k = 0; k < cands.length; k++) if (cands[k].req === st) { pick = cands[k]; break; }
                if (!pick) for (k = 0; k < cands.length; k++) if (cands[k].req === 0) { pick = cands[k]; break; }
            }
            if (!pick) pick = cands[0];
            cur = { geom: pick.geom, spline: n.index, key: graph.geoms[pick.geom].key, t: pick.rev ? 1 : 0 };
            d = pick.rev ? -1 : 1;
        }
        return { length: acc, hit: false, loop: true, end: endAt(cur.t), ids: ids, segments: segs };
    }

    // ---- Switch lining plan ----------------------------------------------------------------------
    // stateOf(id) -> current SwitchState (number) or null if unknown. idFor(splineId) -> id to command
    // (world.json switch id; defaults to the spline id). Returns the exact commands for misaligned switches only.
    function switchPlan(path, stateOf, idFor) {
        var list = [], byId = {}, conflicts = [];
        ((path && path.switches) || []).forEach(function (sw) {
            var cmdId = idFor ? idFor(sw.id) : sw.id;
            if (cmdId == null) cmdId = sw.id;
            if (byId[sw.id]) {
                if (byId[sw.id].required !== sw.required) conflicts.push({ id: sw.id, states: [byId[sw.id].required, sw.required] });
                return;
            }
            var cur = num(stateOf ? stateOf(sw.id) : null);
            var e = { id: sw.id, cmdId: cmdId, required: sw.required, current: cur, aligned: cur === sw.required, unknown: cur == null,
                x: sw.x, y: sw.y, facing: sw.facing, order: list.length + 1 };
            byId[sw.id] = e;
            list.push(e);
        });
        var misaligned = list.filter(function (e) { return !e.aligned; });
        return {
            switches: list,
            aligned: list.length - misaligned.length,
            misaligned: misaligned,
            conflicts: conflicts,
            commands: misaligned.map(function (e) { return { cmd: "switch", args: { id: e.cmdId, state: e.required } }; })
        };
    }

    // ---- XZX-39: overlap between two active routes ---------------------------------------------
    // Track pieces (spline ids) a path drives over, each once, in path order.
    function trackIds(path) {
        var seen = {}, out = [];
        ((path && path.segments) || []).forEach(function (s) {
            var id = s.id != null ? String(s.id) : null;
            if (id == null || seen[id]) return;
            seen[id] = true;
            out.push(id);
        });
        return out;
    }
    // Track pieces both paths use (ids, in pathA order).
    function sharedTracks(pathA, pathB) {
        var inB = {};
        trackIds(pathB).forEach(function (id) { inB[id] = true; });
        return trackIds(pathA).filter(function (id) { return inB[id]; });
    }
    // Switches both paths go through but need on different legs: [{ id, a, b, x, y }] (a / b = required state).
    function conflictingSwitches(pathA, pathB) {
        var need = {};
        ((pathB && pathB.switches) || []).forEach(function (sw) {
            var k = String(sw.id);
            if (!(k in need)) need[k] = sw.required;
        });
        var done = {}, out = [];
        ((pathA && pathA.switches) || []).forEach(function (sw) {
            var k = String(sw.id);
            if (done[k] || !(k in need)) return;
            done[k] = true;
            if (need[k] !== sw.required) out.push({ id: sw.id, a: sw.required, b: need[k], x: sw.x, y: sw.y });
        });
        return out;
    }
    function routeOverlap(pathA, pathB) {
        return { shared: sharedTracks(pathA, pathB), conflicts: conflictingSwitches(pathA, pathB) };
    }

    // ---- Grade profile ---------------------------------------------------------------------------
    // Samples the path every ~opts.step cm (default 500 = 5 m) in the direction of travel.
    // Grade (%) is smoothed over opts.window cm (default 1500 = 15 m, about a car length) to ignore
    // tiny kinks at spline joins. opts.trainMax (%) marks stretches where the uphill grade exceeds it.
    function gradeProfile(graph, path, opts) {
        opts = opts || {};
        var step = opts.step || 500, win = opts.window == null ? 1500 : opts.window;
        var pts = [];
        var dAcc = 0, last = null;
        ((path && path.segments) || []).forEach(function (s, si) {
            var geo = graph.geoms[s.geom];
            var n = Math.max(1, Math.ceil(s.length / step));
            for (var i = 0; i <= n; i++) {
                if (i === 0 && last) continue;
                var t = s.ta + (s.tb - s.ta) * (i / n);
                var p = curveAt(geo.g, t);
                if (last) dAcc += Math.sqrt((p.x - last.x) * (p.x - last.x) + (p.y - last.y) * (p.y - last.y));
                pts.push({ d: dAcc, x: p.x, y: p.y, z: p.z, seg: si });
                last = p;
            }
        });
        if (!pts.length) return { points: [], length: 0, rise: 0, fall: 0, net: 0, maxUp: 0, maxDown: 0, exceed: [] };
        // Smoothed grade at each point: slope over [d - win/2, d + win/2] (clamped to the path).
        var half = win / 2, lo = 0, hi = 0;
        for (var j = 0; j < pts.length; j++) {
            var dj = pts[j].d;
            while (lo < j && pts[lo].d < dj - half) lo++;
            if (hi < j) hi = j;
            while (hi < pts.length - 1 && pts[hi + 1].d <= dj + half) hi++;
            var a = pts[lo], b = pts[hi];
            var run = b.d - a.d;
            pts[j].grade = run > 1 ? 100 * (b.z - a.z) / run : 0;
        }
        var rise = 0, fall = 0, maxUp = 0, maxDown = 0, maxUpAt = 0, maxDownAt = 0, minZ = Infinity, maxZ = -Infinity;
        for (var k = 0; k < pts.length; k++) {
            var p2 = pts[k];
            if (k) { var dz = p2.z - pts[k - 1].z; if (dz > 0) rise += dz; else fall -= dz; }
            if (p2.grade > maxUp) { maxUp = p2.grade; maxUpAt = p2.d; }
            if (p2.grade < maxDown) { maxDown = p2.grade; maxDownAt = p2.d; }
            if (p2.z < minZ) minZ = p2.z;
            if (p2.z > maxZ) maxZ = p2.z;
        }
        return { points: pts, length: pts[pts.length - 1].d, rise: rise, fall: fall, net: pts[pts.length - 1].z - pts[0].z,
            maxUp: maxUp, maxUpAt: maxUpAt, maxDown: maxDown, maxDownAt: maxDownAt, minZ: minZ, maxZ: maxZ,
            exceed: exceedRanges(pts, num(opts.trainMax)) };
    }

    // Stretches whose smoothed uphill grade is above the limit (%). Each: { from, to (cm along), peak (%), i0, i1 }.
    function exceedRanges(points, limit) {
        var out = [];
        if (limit == null) return out;
        var cur = null;
        points.forEach(function (p, i) {
            if (p.grade > limit) {
                if (!cur) cur = { from: i ? points[i - 1].d : p.d, to: p.d, peak: p.grade, i0: i, i1: i };
                cur.to = p.d; cur.i1 = i;
                if (p.grade > cur.peak) cur.peak = p.grade;
            } else if (cur) { out.push(cur); cur = null; }
        });
        if (cur) out.push(cur);
        return out;
    }

    function gradeBand(pct) {
        var a = Math.abs(pct);
        if (a < GRADE_GENTLE) return "gentle";
        if (a < GRADE_MODERATE) return "moderate";
        return "steep";
    }

    // Imperial formatting (the map shows pounds/lbf; distances in feet and miles).
    function fmtDist(cm) {
        var ft = cm / CM_PER_FT;
        if (Math.abs(ft) < 2640) return Math.round(ft).toLocaleString("en-US") + " ft";
        return (ft / FT_PER_MI).toFixed(2) + " mi";
    }
    function fmtFt(cm) { return Math.round(cm / CM_PER_FT).toLocaleString("en-US") + " ft"; }

    return {
        CM_PER_FT: CM_PER_FT, GRADE_GENTLE: GRADE_GENTLE, GRADE_MODERATE: GRADE_MODERATE,
        buildGraph: buildGraph, snap: snap, tangentAt: tangentAt, findPath: findPath, routeFrom: routeFrom,
        routeVia: routeVia, arriveDir: arriveDir, concatPaths: concatPaths, walkBackFromEnd: walkBackFromEnd,
        pathContinuous: pathContinuous,
        switchPlan: switchPlan, gradeProfile: gradeProfile, exceedRanges: exceedRanges, gradeBand: gradeBand,
        curveAt: curveAt, fmtDist: fmtDist, fmtFt: fmtFt, legState: legState,
        trackIds: trackIds, sharedTracks: sharedTracks, conflictingSwitches: conflictingSwitches, routeOverlap: routeOverlap,
        walkFrom: walkFrom   // XZX-46
    };
});
