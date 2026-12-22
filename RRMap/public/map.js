(function (P) {
    var canvas = document.getElementById("map");
    var ctx = canvas.getContext("2d");
    var statusEl = document.getElementById("status");
    var hintEl = document.getElementById("hint");
    var panel = document.getElementById("panel");
    var panelTitle = document.getElementById("panel-title");
    var panelBody = document.getElementById("panel-body");
    var followBtn = document.getElementById("follow");
    var teleportBtn = document.getElementById("teleport");

    var view = { cx: 0, cy: 0, zoom: 11, w: 1, h: 1 };
    var follow = true;
    var teleportMode = false;
    var world = null;
    var tracks = null;
    var trackKey = "";
    var lastEventSeq = 0;
    var dirty = true;
    var drag = null;
    var selection = null;
    var hoverHit = null;     // { kind, item } while the overlap chooser is hovered
    var chooserHits = null;  // hits listed in the open chooser, or null
    var tiles = new Map();
    var pending = null;
    var waitReason = "ok";
    var failSince = 0;      // when the current streak of bad/missing/stale polls began; 0 = healthy
    var lastLive = null;    // last snapshot that was not a menu or grace snapshot
    var worldBusy = false;
    // Phase 6 push: the server sends world/tracks/events notices over /api/stream (SSE); the timers
    // below only poll slowly while that stream is healthy, and go back to full polling when it is not.
    var push = { es: null, last: 0, transport: "", again: false };
    var tracksBusy = false;
    var SOFT_WAIT_MS = 5000; // a bad poll streak shorter than this is never shown
    var staleEl = document.getElementById("stale");
    var groundChoice = "auto";
    try { groundChoice = localStorage.getItem("raillink-ground") || "auto"; } catch (e) {}
    var GROUND_CHOICES = ["auto", "mini", "height", "none", "bg6", "bg11", "bg6inv", "bg11inv",
        "bg1", "bg2", "bg3", "bg4", "bg5", "bg8", "bg9", "bg10"];
    // Old RROx community backgrounds (from origin/Archived-version): bg1-5 are Pine Valley, bg8-10 Lake Valley,
    // one 2000 px image each over the old RROx map bounds (game X and Y from -200000 to 200000 cm).
    var OLD_IMAGES = {
        bg1: "Pine Valley topo (light)", bg2: "Pine Valley relief (sand)", bg3: "Pine Valley relief (grey)",
        bg4: "Pine Valley topo with names", bg5: "Pine Valley topo (dark)", bg8: "Lake Valley satellite",
        bg9: "Lake Valley satellite (light)", bg10: "Lake Valley satellite (dark)"
    };
    var OLD_BOUND = 200000;
    var oldImgs = {};
    if (GROUND_CHOICES.indexOf(groundChoice) < 0) groundChoice = "auto";
    var gameManifest = null;    // art/game/maps.json, null until loaded or when the tiles are missing
    var gameManifestState = "loading";
    var gameArtInfo = null;     // /api/status art (packaged?, game_build progress) while the tiles are missing
    var gameManifestRetry = 0;
    var defaultColors = { tracks: "#e8dcbe", switches: "#e2a84a", locos: "#d85a30" };
    var colors = { tracks: defaultColors.tracks, switches: defaultColors.switches, locos: defaultColors.locos };
    try {
        var savedColors = JSON.parse(localStorage.getItem("raillink-colors") || "{}");
        Object.keys(defaultColors).forEach(function (key) {
            if (typeof savedColors[key] === "string" && /^#[0-9a-fA-F]{6}$/.test(savedColors[key])) colors[key] = savedColors[key];
        });
    } catch (e) {}

    function colorWithAlpha(hex, alpha) {
        var n = parseInt(String(hex).slice(1), 16);
        if (!isFinite(n)) return hex;
        return "rgba(" + ((n >> 16) & 255) + "," + ((n >> 8) & 255) + "," + (n & 255) + "," + alpha + ")";
    }

    function saveColors() {
        try { localStorage.setItem("raillink-colors", JSON.stringify(colors)); } catch (e) {}
    }

    // ---- Icons ---------------------------------------------------------------
    // Settings > Icons: "custom" (generated set in /icons/), "game" (extracted game icons in
    // /icons/game/) or "dots" (the old circles). Images are loaded once; anything that is not
    // loaded (yet, or at all) is drawn as the old circle/diamond so the map never goes blank.
    var ICON_CHOICES = ["custom", "game", "dots"];
    var iconChoice = "custom";
    try { iconChoice = localStorage.getItem("raillink-icons") || "custom"; } catch (e) {}
    if (ICON_CHOICES.indexOf(iconChoice) < 0) iconChoice = "custom";
    var CUSTOM_KEYS = ["logging_camp", "sawmill", "coal_mine", "iron_ore_mine", "gold_mine", "oil_field", "cattle_farm", "wheat_farm",
        "smelter", "iron_works", "refinery", "packing_plant", "water_tower", "sand_house", "coal_tower", "firewood",
        "locomotive", "wagon", "boxcar", "switch", "turntable", "telegraph", "player", "engine_house", "pin"];
    var GAME_FILES = {
        logging_camp: "Logging_Camp_Icon", sawmill: "Sawmill_Icon", coal_mine: "Coal_Mine", iron_ore_mine: "Iron_Ore_Mine_Icon",
        gold_mine: "Gold_Mine", oil_field: "Oil_Field_Icon", cattle_farm: "Cattle_Farm", wheat_farm: "Wheat_Farm",
        smelter: "Smelter_Icon", iron_works: "Iron_Works_Icon", gold_smelter: "Gold_Smelter", stamp_mill: "StampMill",
        refinery: "Rafinery_Icon", packing_plant: "Packing_Plant", freight_depot: "Freight_Depot", railway_agency: "Railway_Agency",
        dredge: "Dredge", telegraph: "Telegraph_Icon", engine_house: "Engine_House_Icon", water_well: "Waterwell",
        water_tower: "Water_Tower_Water", sand_house: "Sand_House_Icon", coal_tower: "Coal_Tower_Icon", firewood: "Firewood_Icon",
        locomotive: "Locomotive_White_Icon", wagon: "Car_White_Icon_Legend", boxcar: "Car_White_Icon_6", switch: "Switch_White_Icon",
        turntable: "Turntable_White_Icon", player: "Player_icon_outline"
    };
    // Types the custom set has no icon for borrow the closest one.
    var CUSTOM_ALIAS = { gold_smelter: "smelter", stamp_mill: "gold_mine", freight_depot: "boxcar", railway_agency: "telegraph",
        dredge: "gold_mine", water_well: "water_tower" };
    var iconImgs = { custom: {}, game: {} };

    // ---- Custom names -------------------------------------------------------------
    // Saved by server.js in RRMap\data\names.json. Key = level | type | number | game name when the car has a
    // number or name that no other car shares (these survive game restarts); otherwise level | frame id, which only
    // lasts until the game restarts (frame ids are memory addresses).
    var names = {};
    var namesState = "loading";   // loading | ok | off (server has no /api/names yet)
    var nameKeyCache = { src: null, map: null };

    function loadNames() {
        fetch("/api/names", { cache: "no-store" }).then(function (res) {
            if (!res.ok) throw new Error("no names api");
            return res.json();
        }).then(function (body) {
            if (!body || typeof body.names !== "object" || !body.names) throw new Error("bad names");
            names = body.names;
            namesState = "ok";
            dirty = true;
            draw();
        }).catch(function () { namesState = "off"; });
    }

    function gameLabel(item) {
        return labelOf(item && item.name);
    }

    function nameKeyMap() {
        var w = shownWorld();
        if (!w) return new Map();
        if (nameKeyCache.src === w.frames) return nameKeyCache.map;
        var counts = {};
        var parts = {};
        (w.frames || []).forEach(function (f) {
            var base = [w.level || "", f.type || "", labelOf(f.number), gameLabel(f)].join("|").replace(/\|\|+$/, "|");
            parts[f.id] = base;
            counts[base] = (counts[base] || 0) + 1;
        });
        var map = new Map();
        (w.frames || []).forEach(function (f) {
            var hasNameOrNumber = !!(labelOf(f.number) || gameLabel(f));
            var base = parts[f.id];
            map.set(f.id, hasNameOrNumber && counts[base] === 1 ? "n:" + base : "id:" + (w.level || "") + "|" + f.id);
        });
        nameKeyCache = { src: w.frames, map: map };
        return map;
    }

    function nameKey(item) {
        return nameKeyMap().get(item && item.id) || ("id:|" + (item && item.id));
    }

    function customName(item) {
        var rec = names[nameKey(item)];
        return rec && typeof rec.name === "string" ? rec.name : "";
    }

    // What to call a frame in popups, the chooser and tooltips.
    function frameName(item, fallback) {
        return customName(item) || gameLabel(item) || fallback || "";
    }

    function saveName(item, text) {
        return saveNameKey(nameKey(item), text, item);
    }

    function saveNameKey(key, text, item) {
        return fetch("/api/names", {
            method: "POST",
            headers: { "Content-Type": "application/json" },
            body: JSON.stringify({ key: key, name: text, game: gameLabel(item), type: (item && item.type) || "" }),
        }).then(function (res) {
            return res.json().then(function (body) {
                if (!res.ok) throw new Error(body && body.error || "save failed");
                names = body.names || {};
                nameKeyCache = { src: null, map: null };
                dirty = true;
                draw();
            });
        });
    }

    // ---- In-game rename follow-up ---------------------------------------------------
    // After the game acks rename_frame, wait for a snapshot that shows the new game name/number, then
    // tidy the map-side override: drop it when the game name now matches, or move it to the frame's new
    // key (the key includes the game name and number). Any override that equals the game name is dropped.
    var renameFollows = [];
    var renameNotes = {};   // frame id -> last in-game rename result, shown in the name block
    var namesBusy = {};

    function frameById(id) {
        var w = shownWorld();
        var list = (w && w.frames) || [];
        for (var i = 0; i < list.length; i++) if (list[i].id === id) return list[i];
        return null;
    }

    function tidyNames() {
        if (namesState !== "ok") return;
        var w = shownWorld();
        if (!w || !w.frames) return;
        var now = Date.now();
        renameFollows = renameFollows.filter(function (fw) {
            var f = frameById(fw.id);
            if (!f) return now < fw.until;
            var nameOk = fw.name === undefined || gameLabel(f) === fw.name;
            var numOk = fw.number === undefined || labelOf(f.number) === fw.number;
            if (!(nameOk && numOk)) return now < fw.until;
            var rec = names[fw.oldKey];
            var newKey = nameKey(f);
            var job = null;
            if (rec && rec.name && rec.name !== gameLabel(f) && newKey !== fw.oldKey) {
                job = saveNameKey(newKey, rec.name, f).then(function () { return saveNameKey(fw.oldKey, "", f); });
            } else if (rec && (rec.name === gameLabel(f) || newKey !== fw.oldKey)) {
                job = saveNameKey(fw.oldKey, "", f);
            }
            var done = function () {
                if (selection && selection.id === f.id && !panel.contains(document.activeElement)) {
                    if (selection.kind === "engine") openEngine(f);
                    else if (selection.kind === "car") openCar(f);
                }
            };
            if (job) job.then(done).catch(function () {}); else done();
            return false;
        });
        w.frames.forEach(function (f) {
            var key = nameKey(f);
            var rec = names[key];
            if (!rec || !rec.name || rec.name !== gameLabel(f) || namesBusy[key]) return;
            namesBusy[key] = true;
            saveNameKey(key, "", f).catch(function () {}).then(function () { delete namesBusy[key]; });
        });
    }

    // ---- Brake tint ---------------------------------------------------------------
    // frames[].brake is AFramecar.MyBrake.BrakeValue (fallback BrakeInput), 0..1. A missing or
    // non-numeric value counts as 0 so older exports still draw normally.
    var showBrakeTint = true;
    try { showBrakeTint = localStorage.getItem("raillink-braketint") !== "0"; } catch (e) {}
    var BRAKE_RGB = [227, 38, 43];
    var tintCanvas = null;

    function brakeFrac(item) {
        var v = item ? Number(item.brake) : NaN;
        if (!isFinite(v)) return 0;
        return Math.max(0, Math.min(1, v));
    }
    function brakeText(item) {
        return "Brake: " + Math.round(brakeFrac(item) * 100) + "%";
    }
    function activeTint(item) {
        var f = showBrakeTint ? brakeFrac(item) : 0;
        return f < 0.01 ? 0 : f;
    }
    function mixHex(hex, frac) {
        var n = parseInt(String(hex).slice(1), 16);
        if (!isFinite(n)) return hex;
        var r = (n >> 16) & 255, g = (n >> 8) & 255, b = n & 255;
        return "rgb(" + Math.round(r + (BRAKE_RGB[0] - r) * frac) + "," + Math.round(g + (BRAKE_RGB[1] - g) * frac) + "," + Math.round(b + (BRAKE_RGB[2] - b) * frac) + ")";
    }
    // The icon recoloured toward red in proportion to frac (red over the icon's own pixels only).
    function tintedIcon(img, size, frac) {
        try {
            if (!tintCanvas) tintCanvas = document.createElement("canvas");
            var dpr = window.devicePixelRatio || 1;
            var px = Math.max(4, Math.ceil(size * dpr));
            tintCanvas.width = px;
            tintCanvas.height = px;
            var t = tintCanvas.getContext("2d");
            if (!t) return img;
            t.clearRect(0, 0, px, px);
            t.imageSmoothingEnabled = true;
            t.imageSmoothingQuality = "high";
            t.drawImage(img, 0, 0, px, px);
            t.globalCompositeOperation = "source-atop";
            t.fillStyle = "rgba(" + BRAKE_RGB.join(",") + "," + (0.85 * frac).toFixed(3) + ")";
            t.fillRect(0, 0, px, px);
            t.globalCompositeOperation = "source-over";
            return tintCanvas;
        } catch (e) {
            return img;
        }
    }
    // Red ring (and soft glow) around a marker; grows with frac so it still reads when the icon is small.
    function brakeHalo(sx, sy, radius, frac) {
        if (!frac) return;
        ctx.save();
        ctx.beginPath();
        ctx.arc(sx, sy, radius, 0, Math.PI * 2);
        ctx.fillStyle = "rgba(" + BRAKE_RGB.join(",") + "," + (0.28 * frac).toFixed(3) + ")";
        ctx.fill();
        ctx.beginPath();
        ctx.arc(sx, sy, radius, 0, Math.PI * 2);
        ctx.strokeStyle = "rgba(" + BRAKE_RGB.join(",") + "," + Math.min(1, 0.25 + 0.75 * frac).toFixed(3) + ")";
        ctx.lineWidth = 1 + 1.6 * frac;
        ctx.stroke();
        ctx.restore();
    }

    function loadIcon(set, key, url, size) {
        var rec = { img: new Image(), state: "loading" };
        rec.img.onload = function () { rec.state = "ok"; dirty = true; draw(); };
        rec.img.onerror = function () { rec.state = "missing"; };
        try { rec.img.src = url; } catch (e) { rec.state = "missing"; }
        (iconImgs[set][key] = iconImgs[set][key] || {})[size] = rec;
    }
    function preloadIcons() {
        CUSTOM_KEYS.forEach(function (k) {
            loadIcon("custom", k, "/icons/" + k + ".png", 64);
            loadIcon("custom", k, "/icons/" + k + "_32.png", 32);
        });
        Object.keys(GAME_FILES).forEach(function (k) { loadIcon("game", k, "/icons/game/" + GAME_FILES[k] + ".png", 128); });
    }
    function iconImage(key, px) {
        if (iconChoice === "dots" || !key) return null;
        var set = iconChoice;
        var k = key;
        if (set === "custom" && !iconImgs.custom[k] && CUSTOM_ALIAS[k]) k = CUSTOM_ALIAS[k];
        var by = iconImgs[set][k];
        if (!by) return null;
        var rec = set === "custom" ? ((px <= 18 && by[32] && by[32].state === "ok") ? by[32] : by[64]) : by[128];
        return rec && rec.state === "ok" && rec.img.naturalWidth > 0 ? rec.img : null;
    }

    // Marker key from the name/type/class text; null when nothing matches.
    function markerKey(item) {
        var t = (String(item.name || "") + " " + String(item.type || "") + " " + String(item["class"] || "")).toLowerCase();
        if (/engine.?house|roundhouse/.test(t)) return "engine_house";
        if (/railexpress|railwayagency|agency/.test(t)) return "railway_agency";
        if (/telegraph/.test(t)) return "telegraph";
        if (/goldsmelter/.test(t)) return "gold_smelter";
        if (/stampmill/.test(t)) return "stamp_mill";
        if (/dredge/.test(t)) return "dredge";
        if (/goldmine/.test(t)) return "gold_mine";
        if (/logcamp|logging/.test(t)) return "logging_camp";
        if (/sawmill/.test(t)) return "sawmill";
        if (/ironoremine/.test(t)) return "iron_ore_mine";
        if (/ironworks/.test(t)) return "iron_works";
        if (/coaltower/.test(t)) return "coal_tower";
        if (/coalmine/.test(t)) return "coal_mine";
        if (/oilfield/.test(t)) return "oil_field";
        if (/cattle/.test(t)) return "cattle_farm";
        if (/wheat/.test(t)) return "wheat_farm";
        if (/smelter/.test(t)) return "smelter";
        if (/refinery/.test(t)) return "refinery";
        if (/meatpacking|packing/.test(t)) return "packing_plant";
        if (/freightdepot/.test(t)) return "freight_depot";
        if (/waterwell/.test(t)) return "water_well";
        if (/watertower|water_tower/.test(t)) return "water_tower";
        if (/sandhouse/.test(t)) return "sand_house";
        if (/firewood|woodrick/.test(t)) return "firewood";
        var kind = String(item.kind || "").toLowerCase();
        if (kind === "water") return "water_tower";
        if (kind === "sand") return "sand_house";
        if (kind === "coal") return "coal_tower";
        if (kind === "firewood") return "firewood";
        return null;
    }

    // Icon size in CSS px: about 14 at zoom 9 and below, about 28 at zoom 14, scaled per kind.
    var KIND_SCALE = { industry: 1, facility: 0.85, turntable: 1, loco: 1.05, car: 0.62, "switch": 0.72, player: 1.05 };
    function baseIconSize() {
        return Math.max(14, Math.min(28, 14 + (view.zoom - 9) * 2.8));
    }
    function iconSize(kind) {
        var s = baseIconSize() * (KIND_SCALE[kind] || 1);
        return Math.max(kind === "car" ? 9 : 11, Math.round(s));
    }
    function hitRadius(kind, floor) {
        return iconChoice === "dots" ? floor : Math.max(floor, iconSize(kind) / 2 + 3);
    }

    // Draw one icon centred on (sx, sy). rot is radians clockwise (canvas convention),
    // flip mirrors it left-right first. Returns false when no image is ready.
    function drawIcon(key, kind, sx, sy, rot, flip, tint) {
        var size = iconSize(kind);
        var img = iconImage(key, size);
        if (!img) return false;
        ctx.save();
        ctx.translate(sx, sy);
        if (rot) ctx.rotate(rot);
        if (flip) ctx.scale(-1, 1);
        ctx.imageSmoothingEnabled = true;
        ctx.imageSmoothingQuality = "high";
        if (iconChoice === "game" && /^(locomotive|wagon|boxcar|switch|turntable|player)$/.test(key)) {
            ctx.shadowColor = "rgba(0,0,0,0.85)";
            ctx.shadowBlur = 3;
        }
        ctx.drawImage(tint ? tintedIcon(img, size, tint) : img, -size / 2, -size / 2, size, size);
        ctx.restore();
        return true;
    }

    // Heading of a frame on screen: returns { rot, flip } for a side-on icon that faces right,
    // never upside down (it mirrors instead of turning past vertical).
    function sideHeading(item) {
        if (item.yaw == null || !isFinite(Number(item.yaw))) return { rot: 0, flip: false };
        var hd = headingScreen(item.yaw);
        var dx = hd.dx;
        var dy = hd.dy;
        if (dx < 0) return { rot: Math.atan2(dy, -dx), flip: true };
        return { rot: Math.atan2(dy, dx), flip: false };
    }

    // Facilities that sit on top of an industry of the same spot are the same building.
    function dedupedFacilities(world) {
        var inds = world.industries || [];
        return (world.facilities || []).filter(function (f) {
            if (f.x == null || f.y == null) return false;
            return !inds.some(function (i) { return i.x != null && Math.hypot(i.x - f.x, i.y - f.y) < 300; });
        });
    }

    function labelOf(value) {
        return String(value == null ? "" : value).replace(/<br\s*\/?>/gi, " ").replace(/[\r\n]+/g, " ").replace(/ +/g, " ").trim();
    }

    // ---- Cargo and car-type helpers ------------------------------------------------------------
    // Freight names are the game's EFreightType names (export.lua FREIGHT_NAMES). Icons are the old RROx
    // product images (public/icons/products); types without one get a letter badge.
    var FREIGHT_INFO = {
        Lumber: ["Lumber", "lumber_p"], Log: ["Logs", "logs_p"], FireWood: ["Firewood", "firewood_p"], CordWood: ["Cordwood", "cordwood_p"],
        Coal: ["Coal", "coal_p"], CrudeOil: ["Crude oil", "oil_p"], OilBarrel: ["Oil barrels", "barrels_p"], IronOre: ["Iron ore", "ironore_p"],
        RawIron: ["Raw iron", "iron_p"], Rail: ["Rails", "rails_p"], Beam: ["Beams", "beams_p"], Water: ["Water", "water_p"], Sand: ["Sand", "sand_p"],
        SteelPipe: ["Steel pipes", "pipes_p"], CrateTools: ["Tools", "tools_p"], SeedPallet: ["Seed pallets", "seedpallet_p"],
        StrawBale: ["Straw bales", "strawbale_p"], Grain: ["Grain", "grain_p"], Cattle: ["Cattle", null], Meat: ["Meat", null],
        DrinkingWater: ["Drinking water", "water_p"], GoldOre: ["Gold ore", null], RefinedGold: ["Refined gold", null], GoldIngot: ["Gold ingots", null]
    };
    function freightLabel(name) {
        var info = FREIGHT_INFO[name];
        return info ? info[0] : labelOf(name);
    }
    // Cargo of an industry or facility storage: the export's storagetype, else its holdable freight types,
    // else the freight type of a crane on it. "" when none of those is known.
    // Last resort for older RRWorld builds that send neither storagetype nor holds: cargo that only one
    // thing can be, by industry class and storage role.
    var INDUSTRY_CARGO = [
        [/watertower|waterwell/i, { product: "Water" }],
        [/sandhouse/i, { product: "Sand" }],
        [/coaltower/i, { educt: "Coal", product: "Coal" }],
        [/woodrick|firewood/i, { product: "FireWood" }],
        [/coalmine/i, { product: "Coal" }],
        [/ironoremine/i, { product: "IronOre" }],
        [/oilfield/i, { product: "CrudeOil" }],
        [/sawmill/i, { educt: "Log" }]
    ];
    function industryCargo(store, owner) {
        var cls = String((owner && (owner.type || owner["class"])) || "");
        for (var i = 0; i < INDUSTRY_CARGO.length; i++) {
            if (INDUSTRY_CARGO[i][0].test(cls)) return INDUSTRY_CARGO[i][1][store.role || "product"] || "";
        }
        return "";
    }
    function storageCargo(store, owner) {
        if (!store) return "";
        var holds = (store.holds || []).filter(function (h) { return h && h !== "None"; });
        if (holds.length > 1) return holds.join("/");
        if (store.type && store.type !== "None") return String(store.type);
        if (holds.length) return holds[0];
        var cr = (store.cranes || []).filter(function (c) { return c && c.freight_type && c.freight_type !== "None"; })[0];
        if (cr) return String(cr.freight_type);
        return industryCargo(store, owner);
    }
    function cargoText(name) {
        return String(name || "").split("/").filter(Boolean).map(freightLabel).join(" / ");
    }
    // Old RROx default colours per car type (plugins/map/src/shared/settings.ts), keyed by lower-case type.
    var CAR_COLORS = {
        flatcar_logs: "#cd5c5c", flatcar_cordwood: "#ffa500", flatcar_stakes: "#adff2f", flatcar_hopper: "#bc8f8f", hopperbb: "#9d7777",
        flatcar_tanker: "#d3d3d3", tankcarnco: "#c5c5c5", boxcar: "#808080", stockcar: "#6b6b6b", skeletoncar: "#cd775c",
        plantationcar_flatcar: "#6b6b6b", plantationcar_flatcar_logs: "#cd5c5c", plantationcar_flatcar_stakes: "#adff2f",
        plantationcar_flatcar_stakes_bulkhead: "#ffa500", plantationcar_hopper_small: "#9d7777", plantationcar_hopper_medium: "#9d7777",
        plantationcar_hopper_large: "#9d7777", plantationcar_tanker: "#d3d3d3", plantationcar_boxcar: "#6b6b6b",
        ventilatedboxcarcc: "#cd5c5c", watercar: "#5b92cd", oahuwatercar: "#5a8bbf", caboose: "#ff5e5e", waycar: "#ff5e5e",
        plow: "#f0a330", coach_dsprr_1: "#add8e6", coach_dsprr_2: "#add8e6"
    };
    var TENDER_COLOR = "#4a4a4a";   // RROx drew tenders black; a dark grey still shows on the dark map
    var CAR_DEFAULT = "#8aa0a8";
    function carBaseColor(f) {
        var key = String(f.type || "").toLowerCase();
        if (CAR_COLORS[key]) return CAR_COLORS[key];
        var cls = String(f["class"] || "").toLowerCase().replace(/_c$/, "");
        if (CAR_COLORS[cls]) return CAR_COLORS[cls];
        if (f.is_tender || /tender/.test(key + " " + cls)) return TENDER_COLOR;
        for (var k in CAR_COLORS) if (key && key.indexOf(k) >= 0) return CAR_COLORS[k];
        return CAR_DEFAULT;
    }
    // Load fraction 0..1 for a freight car, or null when the car carries no freight component.
    // Without freight_max (older export) a loaded car counts as full.
    function carLoadFrac(f) {
        if (!f || f.loco) return null;
        var amt = Number(f.freight_amount);
        if (f.freight_amount == null || !isFinite(amt)) return null;
        if (amt <= 0 || !f.freight_type || f.freight_type === "None") return 0;
        var max = Number(f.freight_max);
        if (isFinite(max) && max > 0) return Math.max(0, Math.min(1, amt / max));
        return 1;
    }
    function loadWord(f) {
        var lf = carLoadFrac(f);
        if (lf == null) return "";
        if (lf <= 0) return "empty";
        var max = Number(f.freight_max);
        if (!(isFinite(max) && max > 0)) return "loaded";
        return lf >= 0.999 ? "full" : "partial";
    }

    // ---- Layers, track types, car colours (XZX-22 items 4-6) -----------------------------------
    // Saved in localStorage "raillink-layers" as { layers: { key: false }, tracks: { key: false } }; missing = shown.
    var LAYERS = [
        { key: "industries", label: "Industries" },
        { key: "loaders", label: "Loaders (spotting)" },
        { key: "unloaders", label: "Unload points (spotting)" },   // XZX-64
        { key: "facilities", label: "Water, sand, coal, firewood" },
        { key: "switches", label: "Switches" },
        { key: "turntables", label: "Turntables" },
        { key: "locos", label: "Locomotives" },
        { key: "cars", label: "Cars" },
        { key: "players", label: "Players" }
    ];
    // Spline classes seen in world_tracks.json: type Bridge = trestle_wood_01 / trestle_steel_01 / bridge_truss,
    // type Ballast = ballast_h05 / h10 (bank, no rails), class wall_01 (rails on a wall), type Bumper = bumper_V2.
    // Colours follow the old RROx spline colours (wooden bridge orange, iron bridge light blue, bank khaki,
    // wall grey, bumper red); the truss bridge gets a deeper blue so it differs from a steel trestle.
    var TRACK_TYPES = [
        { key: "track", label: "Track", color: null, rails: true },
        { key: "wood_trestle", label: "Wooden trestle", color: "#ffa500", rails: true },
        { key: "steel_trestle", label: "Steel trestle", color: "#add8e6", rails: true },
        { key: "truss_bridge", label: "Steel truss bridge", color: "#4f8fe0", rails: true },
        { key: "wall", label: "Wall", color: "#a9a9a9", rails: true },
        { key: "ballast", label: "Ballast bank (no rails)", color: "#bdb76b", rails: false },
        { key: "bumper", label: "Bumper (track end)", color: "#e6020e", rails: true },
        { key: "tunnel", label: "Tunnel", color: "#9b7bd1", rails: true }
    ];
    var TRACK_TYPE = {};
    TRACK_TYPES.forEach(function (t) { TRACK_TYPE[t.key] = t; });
    var layerState = { layers: {}, tracks: {}, open: false };
    try {
        var savedLayers = JSON.parse(localStorage.getItem("raillink-layers") || "{}");
        if (savedLayers && typeof savedLayers === "object") {
            if (savedLayers.layers && typeof savedLayers.layers === "object") layerState.layers = savedLayers.layers;
            if (savedLayers.tracks && typeof savedLayers.tracks === "object") layerState.tracks = savedLayers.tracks;
            layerState.open = savedLayers.open === true;
        }
    } catch (e) {}
    function saveLayers() {
        try { localStorage.setItem("raillink-layers", JSON.stringify(layerState)); } catch (e) {}
    }
    function layerOn(key) { return layerState.layers[key] !== false; }
    function trackOn(key) { return layerState.tracks[key] !== false; }
    var carStyle = "type";
    try { carStyle = localStorage.getItem("raillink-carstyle") === "icon" ? "icon" : "type"; } catch (e) {}

    var FUEL_KEYS = { water_tower: 1, water_well: 1, sand_house: 1, coal_tower: 1, firewood: 1 };
    // Industries that are really fuel/water stops follow the "facilities" layer.
    function industryLayer(item) {
        return FUEL_KEYS[markerKey(item)] ? "facilities" : "industries";
    }

    function trackCat(t) {
        var cls = String(t["class"] || "").toLowerCase();
        var ty = String(t.type || "");
        if (ty === "Bumper" || cls.indexOf("bumper") >= 0) return "bumper";
        if (ty === "Ballast" || /splinetrack_ballast/.test(cls)) return "ballast";
        if (ty === "Tunnel") return "tunnel";
        if (cls.indexOf("wall") >= 0) return "wall";
        if (ty === "Bridge" || /trestle|bridge/.test(cls)) {
            if (/truss/.test(cls)) return "truss_bridge";
            if (/steel|iron/.test(cls)) return "steel_trestle";
            return "wood_trestle";
        }
        return "track";
    }
    var trackCountCache = { src: null, counts: {} };
    function trackCounts() {
        var list = tracks && tracks.tracks;
        if (!list) return {};
        if (trackCountCache.src === list) return trackCountCache.counts;
        var counts = {};
        list.forEach(function (t) { if (t) { var c = trackCat(t); counts[c] = (counts[c] || 0) + 1; } });
        trackCountCache = { src: list, counts: counts };
        return counts;
    }
    function trackColor(key) {
        var t = TRACK_TYPE[key];
        return t && t.color ? t.color : colors.tracks;
    }

    // Product icons for cargo (old RROx images), loaded on first use.
    var productImgs = {};
    function productImage(freight) {
        var info = FREIGHT_INFO[freight];
        if (!info || !info[1]) return null;
        var rec = productImgs[info[1]];
        if (!rec) {
            rec = productImgs[info[1]] = { img: new Image(), state: "loading" };
            rec.img.onload = function () { rec.state = "ok"; dirty = true; draw(); };
            rec.img.onerror = function () { rec.state = "missing"; };
            try { rec.img.src = "/icons/products/" + info[1] + ".png"; } catch (e) { rec.state = "missing"; }
        }
        return rec.state === "ok" && rec.img.naturalWidth > 0 ? rec.img : null;
    }
    function cargoIconEl(freight) {
        var info = FREIGHT_INFO[freight];
        if (info && info[1]) {
            var im = document.createElement("img");
            im.className = "cargo-icon";
            im.src = "/icons/products/" + info[1] + ".png";
            im.alt = "";
            return im;
        }
        var b = document.createElement("span");
        b.className = "cargo-icon letter";
        b.textContent = freight ? String(freightLabel(freight)).charAt(0) : "?";
        return b;
    }

    function roundRectPath(x, y, w, h, r) {
        ctx.beginPath();
        ctx.moveTo(x + r, y);
        ctx.lineTo(x + w - r, y);
        ctx.arcTo(x + w, y, x + w, y + r, r);
        ctx.lineTo(x + w, y + h - r);
        ctx.arcTo(x + w, y + h, x + w - r, y + h, r);
        ctx.lineTo(x + r, y + h);
        ctx.arcTo(x, y + h, x, y + h - r, r);
        ctx.lineTo(x, y + r);
        ctx.arcTo(x, y, x + r, y, r);
        ctx.closePath();
    }
    // A car as a body along its heading: outline in the type colour, filled from one end in proportion to
    // the load (empty = outline only, full = solid). Cars without freight (tenders, cabooses) are solid.
    // The brake shows as a red halo plus a red outline drawn last, so it reads over any type colour.
    function drawCarBody(item, p, bt) {
        var ppc = P.pxPerCm(view.zoom);
        var len = Math.max(10, Math.min(30, 1000 * ppc));
        var wid = Math.max(5, Math.round(len * 0.4));
        var yaw = Number(item.yaw);
        var hd = headingScreen(yaw);
        var rot = isFinite(yaw) ? Math.atan2(hd.dy, hd.dx) : 0;
        var color = carBaseColor(item);
        var lf = carLoadFrac(item);
        if (bt) brakeHalo(p.sx, p.sy, len / 2 + 3, bt);
        ctx.save();
        ctx.translate(p.sx, p.sy);
        ctx.rotate(rot);
        roundRectPath(-len / 2, -wid / 2, len, wid, Math.min(3, wid / 2));
        ctx.fillStyle = "rgba(18, 22, 20, 0.9)";
        ctx.fill();
        if (lf == null || lf > 0) {
            ctx.save();
            ctx.clip();
            ctx.fillStyle = color;
            var fw = lf == null ? len : Math.max(2, len * lf);
            ctx.fillRect(-len / 2, -wid / 2, fw, wid);
            ctx.restore();
            roundRectPath(-len / 2, -wid / 2, len, wid, Math.min(3, wid / 2));
        }
        ctx.lineWidth = 1.6;
        ctx.strokeStyle = color;
        ctx.stroke();
        if (bt) {
            ctx.lineWidth = 1.4 + 1.6 * bt;
            ctx.strokeStyle = "rgba(" + BRAKE_RGB.join(",") + "," + Math.min(1, 0.35 + 0.65 * bt).toFixed(3) + ")";
            ctx.stroke();
        }
        ctx.restore();
        if (lf != null && lf > 0 && len >= 16) {
            var img = productImage(item.freight_type);
            if (img) {
                // a light badge just above the car (the icons are black line art)
                var s = Math.min(16, len * 0.55);
                var bx = p.sx - s / 2, by = p.sy - wid / 2 - s - 3;
                ctx.save();
                ctx.shadowColor = "rgba(0,0,0,0.6)";
                ctx.shadowBlur = 2;
                roundRectPath(bx - 1, by - 1, s + 2, s + 2, 3);
                ctx.fillStyle = "rgba(243, 239, 228, 0.92)";
                ctx.fill();
                ctx.restore();
                ctx.drawImage(img, bx, by, s, s);
            }
        }
    }

    // ---- Layers panel (toggles + legend) ---------------------------------------------------------
    var layersEl = document.getElementById("layers");
    var lastTypeSig = "";
    var layersBtn = document.getElementById("layers-open");
    var layersBody = document.getElementById("layers-body");
    function checkRow(parent, label, on, onChange, swatch, count) {
        var row = document.createElement("label");
        row.className = "lyr";
        var box = document.createElement("input");
        box.type = "checkbox";
        box.checked = on;
        box.addEventListener("change", function () { onChange(!!box.checked); });
        row.appendChild(box);
        if (swatch) row.appendChild(swatch);
        var t = document.createElement("span");
        t.textContent = label;
        row.appendChild(t);
        if (count != null) {
            var c = document.createElement("small");
            c.textContent = String(count);
            row.appendChild(c);
        }
        parent.appendChild(row);
        return box;
    }
    function lineSwatch(key) {
        var t = TRACK_TYPE[key];
        var i = document.createElement("i");
        i.className = "lsw " + key;
        var c = trackColor(key);
        if (key === "track") i.style.background = "linear-gradient(transparent 42%, " + c + " 42%, " + c + " 58%, transparent 58%)";
        else if (key === "ballast" || key === "wall") i.style.background = "linear-gradient(transparent 15%, " + colorWithAlpha(c, key === "ballast" ? 0.55 : 0.7) + " 15%, " + colorWithAlpha(c, key === "ballast" ? 0.55 : 0.7) + " 85%, transparent 85%)";
        else if (key === "bumper") i.style.background = "linear-gradient(90deg, transparent 70%, " + c + " 70%, " + c + " 84%, transparent 84%), linear-gradient(transparent 40%, " + c + " 40%, " + c + " 60%, transparent 60%)";
        else i.style.background = "linear-gradient(transparent 25%, " + c + " 25%, " + c + " 75%, transparent 75%)";
        if (key === "wall") i.style.backgroundImage = "linear-gradient(transparent 44%, " + colors.tracks + " 44%, " + colors.tracks + " 56%, transparent 56%), linear-gradient(transparent 15%, " + colorWithAlpha(c, 0.7) + " 15%, " + colorWithAlpha(c, 0.7) + " 85%, transparent 85%)";
        return i;
    }
    function carSwatch(color, frac, braked) {
        var i = document.createElement("i");
        i.className = "csw";
        i.style.borderColor = braked ? "rgb(" + BRAKE_RGB.join(",") + ")" : color;
        if (frac > 0) i.style.background = "linear-gradient(90deg, " + color + " " + Math.round(frac * 100) + "%, " + (themeIsLight() ? "#d9d3c4" : "#121614") + " " + Math.round(frac * 100) + "%)";
        if (braked) i.style.boxShadow = "0 0 0 3px rgba(" + BRAKE_RGB.join(",") + ",0.35)";
        return i;
    }
    function renderLayers() {
        if (!layersEl || layersEl.hidden || !layersBody) return;
        layersBody.textContent = "";
        var h = document.createElement("h3");
        h.textContent = "Show";
        layersBody.appendChild(h);
        LAYERS.forEach(function (l) {
            checkRow(layersBody, l.label, layerOn(l.key), function (on) {
                layerState.layers[l.key] = on;
                saveLayers();
                dirty = true;
                draw();
            });
        });
        var h2 = document.createElement("h3");
        h2.textContent = "Track types";
        layersBody.appendChild(h2);
        var counts = trackCounts();
        var any = false;
        TRACK_TYPES.forEach(function (t) {
            if (!counts[t.key] && t.key !== "track") return;
            any = true;
            checkRow(layersBody, t.label, trackOn(t.key), function (on) {
                layerState.tracks[t.key] = on;
                saveLayers();
                dirty = true;
                draw();
            }, lineSwatch(t.key), counts[t.key] || 0);
        });
        if (!any) {
            var none = document.createElement("p");
            none.className = "note small";
            none.textContent = "Waiting for world_tracks.json.";
            layersBody.appendChild(none);
        }
        var tn = document.createElement("p");
        tn.className = "note small";
        tn.textContent = "Unticking a bridge, wall or bumper draws it as plain track; unticking a bank hides it.";
        layersBody.appendChild(tn);
        var h3 = document.createElement("h3");
        h3.textContent = "Cars (" + (carStyle === "type" ? "colour = type, fill = load" : "icons") + ")";
        layersBody.appendChild(h3);
        var leg = document.createElement("div");
        leg.className = "carleg";
        [["Empty", 0, false], ["Partly loaded", 0.5, false], ["Full", 1, false], ["Brake on", 1, true]].forEach(function (x) {
            var s = document.createElement("span");
            s.appendChild(carSwatch("#cd5c5c", x[1], x[2]));
            s.appendChild(document.createTextNode(x[0]));
            leg.appendChild(s);
        });
        layersBody.appendChild(leg);
        var w = shownWorld();
        var types = {};
        ((w && w.frames) || []).forEach(function (f) { if (!f.loco) types[prettyType(f)] = carBaseColor(f); });
        var tl = document.createElement("div");
        tl.className = "carleg types";
        Object.keys(types).sort().forEach(function (name) {
            var s = document.createElement("span");
            s.appendChild(carSwatch(types[name], 1, false));
            s.appendChild(document.createTextNode(name));
            tl.appendChild(s);
        });
        layersBody.appendChild(tl);
        var styleRow = document.createElement("label");
        styleRow.className = "lyr";
        var styleBox = document.createElement("input");
        styleBox.type = "checkbox";
        styleBox.checked = carStyle === "type";
        styleBox.addEventListener("change", function () {
            carStyle = styleBox.checked ? "type" : "icon";
            try { localStorage.setItem("raillink-carstyle", carStyle); } catch (e) {}
            renderLayers();
            dirty = true;
            draw();
        });
        styleRow.appendChild(styleBox);
        var st = document.createElement("span");
        st.textContent = "Colour cars by type and load (off = plain icons)";
        styleRow.appendChild(st);
        layersBody.appendChild(styleRow);
    }
    function setLayers(open) {
        if (!layersEl) return;
        layersEl.hidden = !open;
        layerState.open = !!open;
        saveLayers();
        if (layersBtn) layersBtn.setAttribute("aria-pressed", open ? "true" : "false");
        renderLayers();
    }

    function setStatus(text) {
        statusEl.textContent = text;
    }

    function setHint(text) {
        hintEl.textContent = text;
    }

    function resize() {
        var dpr = window.devicePixelRatio || 1;
        var rect = canvas.getBoundingClientRect();
        view.w = Math.max(1, rect.width);
        view.h = Math.max(1, rect.height);
        canvas.width = Math.floor(view.w * dpr);
        canvas.height = Math.floor(view.h * dpr);
        ctx.setTransform(dpr, 0, 0, dpr, 0, 0);
        dirty = true;
    }

    function tileZoom() {
        return Math.min(12, Math.max(7, Math.round(view.zoom)));
    }

    // XZX-33: the whole map is turned 180 degrees to match the in-game map (game +X is screen right, game +Y is
    // screen down, the orientation of the raw game map texture). The old RROx orientation (+X left, +Y up) is the
    // same picture turned 180. Everything drawn goes through worldToScreen, so the turn happens here once.
    // screenToWorld is the exact inverse. Screen headings are the old ones turned 180 degrees too.
    var MAP_TURN_180 = true;

    function screenToWorld(sx, sy, cx, cy) {
        var center = P.mercator(cx == null ? view.cx : cx, cy == null ? view.cy : cy, view.zoom);
        var dx = sx - view.w / 2, dy = sy - view.h / 2;
        if (MAP_TURN_180) { dx = -dx; dy = -dy; }
        return P.inverse(center.mx + dx, center.my + dy, view.zoom);
    }

    function worldToScreen(x, y) {
        var p = P.mercator(x, y, view.zoom);
        var c = P.mercator(view.cx, view.cy, view.zoom);
        if (MAP_TURN_180) return { sx: view.w / 2 - (p.mx - c.mx), sy: view.h / 2 - (p.my - c.my) };
        return { sx: view.w / 2 + (p.mx - c.mx), sy: view.h / 2 + (p.my - c.my) };
    }

    // Screen direction of a world heading (UE yaw in degrees, 0 faces game +X). Old orientation: (-cos, -sin).
    function headingScreen(yawDeg) {
        var rad = (Number(yawDeg) || 0) * Math.PI / 180;
        if (MAP_TURN_180) return { dx: Math.cos(rad), dy: Math.sin(rad) };
        return { dx: -Math.cos(rad), dy: -Math.sin(rad) };
    }

    // Draw an image that covers the world rectangle whose opposite corners are p and q on screen. After the 180
    // degree turn p can be the bottom-right corner, so the image is drawn turned 180 (both sizes negative).
    function drawImageBetween(img, p, q, pad) {
        var w = q.sx - p.sx, h = q.sy - p.sy;
        if (w >= 0 && h >= 0) {
            ctx.drawImage(img, p.sx, p.sy, w + pad, h + pad);
            return;
        }
        ctx.save();
        ctx.translate(p.sx, p.sy);
        ctx.rotate(Math.PI);
        ctx.drawImage(img, 0, 0, -w + pad, -h + pad);
        ctx.restore();
    }

    function onScreen(pt, pad) {
        return pt.sx >= -pad && pt.sy >= -pad && pt.sx <= view.w + pad && pt.sy <= view.h + pad;
    }

    // Ground is either a game map ({ game, style }) or an old RROx tile set ("bg6", "bg11"), or null.
    // Auto, Minimap and Height lines always use the game images for the loaded level.
    function activeGround() {
        if (groundChoice === "none") return null;
        if (groundChoice === "bg6" || groundChoice === "bg11") return groundChoice;
        if (groundChoice === "bg6inv" || groundChoice === "bg11inv") return { tiles: groundChoice.replace("inv", ""), invert: true };
        if (OLD_IMAGES[groundChoice]) return { img: groundChoice };
        var w = shownWorld();
        var key = P.gameMap(w && (w.level || w.world), gameManifest && gameManifest.maps ? Object.keys(gameManifest.maps) : null);
        if (!key || !gameManifest || !gameManifest.maps || !gameManifest.maps[key]) return null;
        return { game: key, style: groundChoice === "mini" || groundChoice === "height" ? groundChoice : "maxi" };
    }

    function groundLabel(set) {
        if (set === "bg6") return "old Pine Valley tiles";
        if (set === "bg11") return "old Lake Valley tiles";
        if (set && set.tiles) return "old " + (set.tiles === "bg6" ? "Pine" : "Lake") + " Valley tiles, inverted";
        if (set && set.img) return "old " + OLD_IMAGES[set.img];
        if (set && set.game) return "game map" + (set.style === "mini" ? " (minimap)" : set.style === "height" ? " + height lines" : "");
        return "";
    }

    function loadGameManifest() {
        fetch("/game/maps.json", { cache: "no-store" }).then(function (res) {
            if (!res.ok) throw new Error("missing");
            return res.json();
        }).then(function (body) {
            gameManifest = body;
            gameManifestState = "ok";
            describeWorld();
            dirty = true;
            draw();
        }).catch(function () {
            gameManifestState = "missing";
            describeWorld();
            // XZX-52: RailLink may be building the tiles right now; ask how far it is and look again in 10 s.
            fetch("/api/status", { cache: "no-store" }).then(function (res) { return res.ok ? res.json() : null; }).then(function (st) {
                gameArtInfo = st && st.art ? st.art : null;
                describeWorld();
            }).catch(function () {});
            clearTimeout(gameManifestRetry);
            gameManifestRetry = setTimeout(loadGameManifest, 10000);
        });
    }

    function gameArtHint() {
        var b = gameArtInfo && gameArtInfo.game_build;
        if (b && b.state === "building") {
            var pct = b.total ? Math.floor(100 * b.done / b.total) : 0;
            return "Building the game map images from your game files (" + pct + "%" + (b.map ? ", " + b.map : "") + "). Tracks are from the live world; the images appear when they are done.";
        }
        var why = b && b.state === "failed" && b.error ? " Last try: " + b.error + "." : "";
        if (gameArtInfo && gameArtInfo.packaged) return "Game map images are missing from the art\\game folder next to RailLink.exe. RailLink builds them from your game files when it starts; run RailLink.exe --rebuild-art to try again." + why;
        return "Game map tiles are missing from RRMap\\art\\game. The map server builds them from your game files when it starts (node release\\mapart.js); see HANDOFF.md." + why;
    }

    function requestGameTile(map, kind, level, tx, ty) {
        var key = "game/" + map + "/" + kind + "/" + level + "/" + tx + "_" + ty;
        if (tiles.has(key)) return tiles.get(key);
        var rec = { img: new Image(), state: "loading" };
        rec.img.onload = function () { rec.state = "ok"; dirty = true; draw(); };
        rec.img.onerror = function () { rec.state = "missing"; };
        var ext = gameManifest && /^(jpg|png|webp)$/.test(gameManifest.ext) ? gameManifest.ext : "webp";
        rec.img.src = "/" + key + "." + ext;
        tiles.set(key, rec);
        return rec;
    }

    // Tiles are pre-rotated so tile (tx, ty) has its top-left corner at X = half - tx*tile*cm, Y = half - ty*tile*cm.
    // XZX-33: the view is turned 180 degrees (game +X is screen right, +Y is screen down), so each tile is drawn
    // turned 180 as well and the corners still line up with the tracks. Corners go through the same projection as tracks.
    function drawGameLevel(map, kind, info, lv) {
        var half = info.half;
        var cm = lv.cm_per_px;
        var span = (gameManifest.tile || 512) * cm;
        var a = screenToWorld(0, 0);
        var b = screenToWorld(view.w, view.h);
        var xMax = Math.max(a.x, b.x), xMin = Math.min(a.x, b.x);
        var yMax = Math.max(a.y, b.y), yMin = Math.min(a.y, b.y);
        var tx0 = Math.max(0, Math.floor((half - xMax) / span));
        var tx1 = Math.min(lv.tiles - 1, Math.floor((half - xMin) / span));
        var ty0 = Math.max(0, Math.floor((half - yMax) / span));
        var ty1 = Math.min(lv.tiles - 1, Math.floor((half - yMin) / span));
        for (var ty = ty0; ty <= ty1; ty++) {
            for (var tx = tx0; tx <= tx1; tx++) {
                var rec = requestGameTile(map, kind, lv.level, tx, ty);
                if (rec.state !== "ok") continue;
                var x0 = half - tx * span, y0 = half - ty * span;
                var p = worldToScreen(x0, y0);
                var q = worldToScreen(x0 - rec.img.naturalWidth * cm, y0 - rec.img.naturalHeight * cm);
                drawImageBetween(rec.img, p, q, 0.5);
            }
        }
    }

    function drawGameKind(map, kind, info) {
        var levels = info.levels || [];
        if (!levels.length) return;
        var coarse = levels[levels.length - 1];
        // Finest level needed: image pixels no larger than about 1.25 screen pixels.
        var ppc = P.pxPerCm(view.zoom);
        var pick = levels[0];
        for (var i = levels.length - 1; i >= 0; i--) {
            if (levels[i].cm_per_px * ppc <= 1.25) { pick = levels[i]; break; }
        }
        // The coarse level is always drawn first so a pan or zoom never shows a hole while finer tiles load.
        drawGameLevel(map, kind, info, coarse);
        if (pick !== coarse) drawGameLevel(map, kind, info, pick);
    }

    function drawGame(g) {
        var info = gameManifest.maps[g.game];
        if (g.style === "mini") {
            drawGameKind(g.game, "mini", info);
            return;
        }
        drawGameKind(g.game, "maxi", info);
        if (g.style === "height") {
            ctx.globalCompositeOperation = "screen";
            ctx.globalAlpha = 0.45;
            drawGameKind(g.game, "height", info);
        }
    }

    function requestTile(set, z, x, y) {
        var ext = set === "bg6" ? "webp" : "png";
        var key = set + "/" + z + "/" + x + "/" + y;
        if (tiles.has(key)) return tiles.get(key);
        var rec = { img: new Image(), state: "loading" };
        rec.img.onload = function () { rec.state = "ok"; dirty = true; draw(); };
        rec.img.onerror = function () { rec.state = "missing"; };
        rec.img.src = "/" + key + "." + ext;
        tiles.set(key, rec);
        return rec;
    }

    function drawOldImage(name) {
        var rec = oldImgs[name];
        if (!rec) {
            rec = oldImgs[name] = { img: new Image(), state: "loading" };
            rec.img.onload = function () { rec.state = "ok"; dirty = true; draw(); };
            rec.img.onerror = function () { rec.state = "missing"; describeWorld(); };
            rec.img.src = "/bg/" + name + ".jpg";
        }
        if (rec.state !== "ok") return;
        var p = worldToScreen(OLD_BOUND, OLD_BOUND);
        var q = worldToScreen(-OLD_BOUND, -OLD_BOUND);
        drawImageBetween(rec.img, p, q, 0);
    }

    // XZX-55: ground tiles, then in dark mode one translucent dark fill over them (the tracks and markers are
    // drawn afterwards, so they keep their colours). One fillRect per frame, no per-tile filter.
    function drawGround() {
        drawTiles();
        var a = window.RRTheme ? RRTheme.dimAlpha() : 0;
        if (!(a > 0) || !activeGround()) return;
        ctx.save();
        ctx.filter = "none";
        ctx.globalAlpha = 1;
        ctx.fillStyle = "rgba(6, 10, 16, " + a.toFixed(3) + ")";
        ctx.fillRect(0, 0, view.w, view.h);
        ctx.restore();
    }

    function themeIsLight() {
        return !!(window.RRTheme && RRTheme.state.theme === "light");
    }

    // XZX-55: the default cream track colour disappears on the light plain background (Ground: None).
    // Only then, and only while the user has not picked their own track colour, draw the rails dark brown.
    function railColor() {
        if (themeIsLight() && !activeGround() && String(colors.tracks).toLowerCase() === defaultColors.tracks) return "#5a4a30";
        return colors.tracks;
    }

    function drawTiles() {
        var set = activeGround();
        if (!set) return;
        if (set.game) {
            drawGame(set);
            return;
        }
        if (set.img) {
            drawOldImage(set.img);
            return;
        }
        if (set.tiles) {
            // the old RROx "inverted" choices: the same hi-res tiles through invert(1)
            ctx.filter = "invert(1)";
            set = set.tiles;
        }
        var tz = tileZoom();
        var scale = Math.pow(2, view.zoom - tz);
        var c = P.mercator(view.cx, view.cy, view.zoom);
        var left = Math.floor(((c.mx - view.w / 2) / scale) / 256) - 1;
        var right = Math.floor(((c.mx + view.w / 2) / scale) / 256) + 1;
        var top = Math.floor(((c.my - view.h / 2) / scale) / 256) - 1;
        var bottom = Math.floor(((c.my + view.h / 2) / scale) / 256) + 1;
        var size = 256 * scale;
        for (var ty = top; ty <= bottom; ty++) {
            for (var tx = left; tx <= right; tx++) {
                var rec = requestTile(set, tz, tx, ty);
                if (rec.state !== "ok") continue;
                var mx = tx * 256 * scale;
                var my = ty * 256 * scale;
                if (MAP_TURN_180) {
                    // tile top-left (mx, my) lands at the bottom-right of the turned tile
                    drawImageBetween(rec.img, { sx: view.w / 2 - (mx - c.mx), sy: view.h / 2 - (my - c.my) },
                        { sx: view.w / 2 - (mx + size - c.mx), sy: view.h / 2 - (my + size - c.my) }, 0.5);
                } else {
                    var sx = view.w / 2 + (mx - c.mx);
                    var sy = view.h / 2 + (my - c.my);
                    ctx.drawImage(rec.img, sx, sy, size + 0.5, size + 0.5);
                }
            }
        }
    }

    function strokeCurve(a, b, ta, tb) {
        var chord = Math.hypot((b.x || 0) - (a.x || 0), (b.y || 0) - (a.y || 0));
        var use = ta && tb && a.x != null && b.x != null && chord > 1;
        if (use) {
            var tlen = Math.hypot(ta.x || 0, ta.y || 0) + Math.hypot(tb.x || 0, tb.y || 0);
            if (tlen > chord * 8) use = false;
        }
        ctx.beginPath();
        if (!use) {
            if (a.x == null) return;
            var p0 = worldToScreen(a.x, a.y);
            ctx.moveTo(p0.sx, p0.sy);
            if (b && b.x != null) {
                var p1 = worldToScreen(b.x, b.y);
                ctx.lineTo(p1.sx, p1.sy);
            }
        } else {
            var steps = 8;
            for (var i = 0; i <= steps; i++) {
                var u = i / steps;
                var o = 1 - u;
                var c1x = a.x + ta.x / 3;
                var c1y = a.y + ta.y / 3;
                var c2x = b.x - tb.x / 3;
                var c2y = b.y - tb.y / 3;
                var x = o * o * o * a.x + 3 * o * o * u * c1x + 3 * o * u * u * c2x + u * u * u * b.x;
                var y = o * o * o * a.y + 3 * o * o * u * c1y + 3 * o * u * u * c2y + u * u * u * b.y;
                var p = worldToScreen(x, y);
                if (i === 0) ctx.moveTo(p.sx, p.sy);
                else ctx.lineTo(p.sx, p.sy);
            }
        }
        ctx.stroke();
    }

    function drawTracks() {
        if (!tracks || !tracks.tracks) return;
        var list = tracks.tracks;
        var ppc = P.pxPerCm(view.zoom);
        var vis = [];
        for (var i = 0; i < list.length; i++) {
            var t = list[i];
            if (!t) continue;
            var a = t.start || { x: t.x, y: t.y };
            var b = t.end || a;
            if (a.x == null) continue;
            var pa = worldToScreen(a.x, a.y);
            var pb = b.x == null ? pa : worldToScreen(b.x, b.y);
            if (!onScreen(pa, 80) && !onScreen(pb, 80)) continue;
            vis.push({ t: t, a: a, b: b, cat: trackCat(t) });
        }
        // 1. beds under the rails: banks, walls, bridges, tunnels (each only while its type is ticked)
        vis.forEach(function (v) {
            var c = v.cat;
            if (c === "track" || c === "bumper" || !trackOn(c)) return;
            ctx.save();
            ctx.lineCap = "butt";
            if (c === "ballast") { ctx.lineWidth = Math.max(3, 1500 * ppc); ctx.strokeStyle = colorWithAlpha(trackColor(c), 0.5); }
            else if (c === "wall") { ctx.lineWidth = Math.max(3.5, 1000 * ppc); ctx.strokeStyle = colorWithAlpha(trackColor(c), 0.75); }
            else if (c === "tunnel") { ctx.lineWidth = Math.max(4, 500 * ppc); ctx.strokeStyle = colorWithAlpha(trackColor(c), 0.75); ctx.setLineDash([6, 4]); }
            else { ctx.lineWidth = Math.max(4.5, 600 * ppc); ctx.strokeStyle = trackColor(c); }
            try { strokeCurve(v.a, v.b, v.t.start_tangent, v.t.end_tangent); } catch (e) {}
            ctx.restore();
        });
        // 2. rails (banks have none)
        ctx.lineWidth = 1.6;
        ctx.strokeStyle = colorWithAlpha(railColor(), 0.9);
        vis.forEach(function (v) {
            if (v.cat === "ballast") return;
            if (v.cat === "track" && !trackOn("track")) return;
            if (v.cat === "bumper" && trackOn("bumper")) return;
            try { strokeCurve(v.a, v.b, v.t.start_tangent, v.t.end_tangent); } catch (e) {}
        });
        // 3. bumpers: the spline in red plus a stop bar across its free end
        if (trackOn("bumper")) vis.forEach(function (v) { if (v.cat === "bumper") drawBumper(v, ppc); });
        // 4. XZX-62: diamond crossings. The exported crossing spline is only one of the two rails; RROx drew the
        // second rail as the same piece turned 90 degrees (cross90) or -45 degrees (cross45) about its middle.
        if (trackOn("track")) vis.forEach(function (v) { if (isCrossing(v.t)) drawCrossingRail(v); });
    }

    // Second rail of a crossing: start/end turned about the middle of the piece (UE yaw turns the same way as atan2).
    function crossingSecondRail(t) {
        var a = t.start, b = t.end;
        if (!a || !b || a.x == null || b.x == null) return null;
        var deg = /cross45/i.test(String(t["class"] || "")) ? -45 : 90;
        var r = deg * Math.PI / 180, c = Math.cos(r), sn = Math.sin(r);
        var mx = (a.x + b.x) / 2, my = (a.y + b.y) / 2;
        function turn(p) {
            var dx = p.x - mx, dy = p.y - my;
            return { x: mx + dx * c - dy * sn, y: my + dx * sn + dy * c };
        }
        return { a: turn(a), b: turn(b) };
    }

    function drawCrossingRail(v) {
        var rail = crossingSecondRail(v.t);
        if (!rail) return;
        ctx.save();
        ctx.lineWidth = 1.6;
        ctx.strokeStyle = colorWithAlpha(railColor(), 0.9);
        ctx.lineCap = "butt";
        var p0 = worldToScreen(rail.a.x, rail.a.y), p1 = worldToScreen(rail.b.x, rail.b.y);
        ctx.beginPath();
        ctx.moveTo(p0.sx, p0.sy);
        ctx.lineTo(p1.sx, p1.sy);
        ctx.stroke();
        ctx.restore();
    }

    function drawBumper(v, ppc) {
        var t = v.t;
        var conn = t.connections || {};
        ctx.save();
        ctx.lineWidth = 2.6;
        ctx.strokeStyle = trackColor("bumper");
        try { strokeCurve(v.a, v.b, t.start_tangent, t.end_tangent); } catch (e) {}
        // the free end is the one with no connection (end by default)
        var atStart = conn.start1 == null && conn.end1 != null;
        var end = atStart ? v.a : v.b;
        var other = atStart ? v.b : v.a;
        var pe = worldToScreen(end.x, end.y);
        var po = worldToScreen(other.x, other.y);
        var dx = pe.sx - po.sx, dy = pe.sy - po.sy;
        var d = Math.hypot(dx, dy) || 1;
        var nx = -dy / d, ny = dx / d;
        var half = Math.max(5, 250 * ppc);
        ctx.lineWidth = 3.5;
        ctx.lineCap = "round";
        ctx.beginPath();
        ctx.moveTo(pe.sx + nx * half, pe.sy + ny * half);
        ctx.lineTo(pe.sx - nx * half, pe.sy - ny * half);
        ctx.stroke();
        ctx.restore();
    }

    function dot(x, y, color, r) {
        if (x == null || y == null) return null;
        var p = worldToScreen(x, y);
        if (!onScreen(p, 20)) return p;
        ctx.beginPath();
        ctx.fillStyle = color;
        ctx.arc(p.sx, p.sy, r, 0, Math.PI * 2);
        ctx.fill();
        return p;
    }

    // ---- Turntables (XZX-62) ----------------------------------------------------
    // The turntable actor sits on the rim of the pit, one radius from the centre in the direction yaw - 90
    // (RROx placed the centre the same way). Its deck spline (spline_id) runs from one end of the deck to the
    // other, so its middle is the pit centre and its length the diameter. The deck angle is the actor yaw plus
    // TurntableRelativeYaw (checked against the deck spline in live snapshots from Aurora Falls and Lake Valley).
    var TT_RADIUS_DEFAULT = 625;   // cm, RROx TurntableDefinitions TURNTABLE_I
    var TT_RADIUS_LARGE = 800;     // cm, RROx TURNTABLE_II (nevada / engine house turntables)
    var trackByIdCache = { src: null, map: null };
    function trackById(id) {
        if (!tracks || !tracks.tracks || id == null) return null;
        if (trackByIdCache.src !== tracks) {
            var m = new Map();
            tracks.tracks.forEach(function (t) { if (t && t.id != null) m.set(String(t.id), t); });
            trackByIdCache = { src: tracks, map: m };
        }
        return trackByIdCache.map.get(String(id)) || null;
    }
    function turntableGeom(item) {
        if (!item || item.x == null || item.y == null) return null;
        var yaw = Number(item.yaw), rel = Number(item.relative_yaw);
        if (!isFinite(yaw)) yaw = 0;
        if (!isFinite(rel)) rel = 0;
        var deck = (yaw + rel) * Math.PI / 180;
        var sp = trackById(item.spline_id);
        if (sp && sp.start && sp.end && sp.start.x != null && sp.end.x != null) {
            var len = Math.hypot(sp.end.x - sp.start.x, sp.end.y - sp.start.y);
            if (isFinite(len) && len > 200) {
                return { cx: (sp.start.x + sp.end.x) / 2, cy: (sp.start.y + sp.end.y) / 2, radius: len / 2, deck: deck, source: "spline" };
            }
        }
        var cls = String(item["class"] || "").toLowerCase();
        var radius = /nevada|enginehouse|pinevalley|large/.test(cls) ? TT_RADIUS_LARGE : TT_RADIUS_DEFAULT;
        var th = (yaw - 90) * Math.PI / 180;
        return { cx: item.x + radius * Math.cos(th), cy: item.y + radius * Math.sin(th), radius: radius, deck: deck, source: "actor" };
    }
    function drawTurntable(g) {
        var c = worldToScreen(g.cx, g.cy);
        var ppc = P.pxPerCm(view.zoom);
        var rp = g.radius * ppc;
        if (!onScreen(c, rp + 20)) return true;
        if (rp < 5) return false;   // too small to read: let the icon show instead
        ctx.save();
        ctx.beginPath();
        ctx.arc(c.sx, c.sy, rp, 0, Math.PI * 2);
        ctx.fillStyle = "rgba(60, 56, 48, 0.55)";
        ctx.fill();
        ctx.lineWidth = Math.max(1.5, Math.min(4, 60 * ppc));
        ctx.strokeStyle = "rgba(20, 20, 18, 0.9)";
        ctx.stroke();
        ctx.lineWidth = Math.max(1, Math.min(2.5, 35 * ppc));
        ctx.strokeStyle = "rgba(170, 160, 135, 0.9)";
        ctx.stroke();
        // deck rail
        var dx = Math.cos(g.deck) * g.radius, dy = Math.sin(g.deck) * g.radius;
        var a = worldToScreen(g.cx - dx, g.cy - dy), b = worldToScreen(g.cx + dx, g.cy + dy);
        ctx.beginPath();
        ctx.moveTo(a.sx, a.sy);
        ctx.lineTo(b.sx, b.sy);
        ctx.lineCap = "butt";
        ctx.lineWidth = Math.max(2.2, Math.min(6, 150 * ppc));
        ctx.strokeStyle = railColor();
        ctx.stroke();
        ctx.restore();
        return true;
    }

    // ---- Switch orientation ----------------------------------------------------
    // world.json has no yaw for switches, but the track export has each switch spline (same id)
    // with start/end. The points ("toe", StartSpline1) are at start; the legs leave from end.
    // Measured against the connected splines: right switch end1 = through, end2 = right branch;
    // left switch end1 = left branch, end2 = through; 3-way end1 = left, end2 = through, end3 = right.
    // SwitchState indexes those legs (state 0 = end1, 1 = end2, 2 = end3).
    var showSwitchLegs = true;
    try { showSwitchLegs = localStorage.getItem("raillink-switchlegs") !== "0"; } catch (e) {}
    var SW_LEN = 1879;        // cm, through leg of every switch blueprint
    var SW_DIV_ALONG = 1863;  // cm along the through direction where the branch ends
    var SW_DIV_LAT = 185;     // cm sideways at the branch end
    var SWITCH_LEGS = {
        right: [{ name: "Through", side: 0 }, { name: "Diverging right", side: 1 }],
        left: [{ name: "Diverging left", side: -1 }, { name: "Through", side: 0 }],
        threeway: [{ name: "Left", side: -1 }, { name: "Through", side: 0 }, { name: "Right", side: 1 }]
    };
    var switchGeomCache = { src: null, map: null };

    // Diamond crossings are exported as switches (class names like BP_SplineTrack_914_switch_cross90_C)
    // but they are not operable switches. Hide them from every switch UI; their spline still draws as track.
    function isCrossing(item) {
        if (!item) return false;
        return /cross/i.test(String(item["class"] || "") + " " + String(item.type || ""));
    }

    function worldSwitches(world) {
        return ((world && world.switches) || []).filter(function (s) { return !isCrossing(s); });
    }

    function switchKind(cls) {
        var c = String(cls || "").toLowerCase();
        if (/3way|threeway/.test(c)) return "threeway";
        if (/left/.test(c)) return "left";
        return "right";
    }

    function switchGeoms() {
        if (!tracks || !tracks.tracks) return null;
        if (switchGeomCache.src === tracks) return switchGeomCache.map;
        var map = new Map();
        tracks.tracks.forEach(function (t) {
            if (!t || !t.switch || !t.id || !t.start || !t.end) return;
            if (isCrossing(t)) return;
            var dx = t.end.x - t.start.x;
            var dy = t.end.y - t.start.y;
            var len = Math.hypot(dx, dy);
            if (!isFinite(len) || len < 100) return;
            // XZX-62: face the switch along its start tangent (the toe direction), not the start->end chord.
            // On left-hand and 3-way switches the exported spline is a diverging leg, so the chord is about
            // 5.7 degrees off the toe direction and the drawn through leg / "Points face" were wrong.
            var tg = t.start_tangent;
            if (tg && isFinite(tg.x) && isFinite(tg.y) && Math.hypot(tg.x, tg.y) > 1) {
                var tl = Math.hypot(tg.x, tg.y);
                dx = tg.x / tl * len;
                dy = tg.y / tl * len;
            }
            var kind = switchKind(t["class"]);
            map.set(String(t.id), { id: t.id, x: t.start.x, y: t.start.y, fx: dx / len, fy: dy / len, len: len, kind: kind, legs: SWITCH_LEGS[kind],
                connections: t.connections || {} });
        });
        switchGeomCache = { src: tracks, map: map };
        return map;
    }

    function geomForSwitch(item) {
        var g = switchGeoms();
        if (!g || !item) return null;
        return g.get(String(item.id)) || g.get(String(item.spline_id)) || null;
    }

    // Screen layout of one switch: toe at p0, unit vector u along the facing direction,
    // right-hand screen vector r. Below a minimum length it is drawn as a schematic so it still reads when zoomed out.
    function switchLayout(item, geo) {
        var p0 = worldToScreen(geo.x, geo.y);
        var p1 = worldToScreen(geo.x + geo.fx * geo.len, geo.y + geo.fy * geo.len);
        var vx = p1.sx - p0.sx;
        var vy = p1.sy - p0.sy;
        var len = Math.hypot(vx, vy);
        var ux = len > 0.5 ? vx / len : (MAP_TURN_180 ? geo.fx : -geo.fx);
        var uy = len > 0.5 ? vy / len : (MAP_TURN_180 ? geo.fy : -geo.fy);
        var minL = iconSize("switch") * 1.5 + 12;
        var L = Math.max(len, minL);
        var spread = 1 - Math.max(0, Math.min(1, (len - 12) / 28));  // 0 at true scale, 1 when tiny
        var ratio = (SW_DIV_LAT / SW_DIV_ALONG) * (1 + spread * 1.8);
        return { p0: p0, ux: ux, uy: uy, rx: -uy, ry: ux, L: L, ratio: ratio, trueLen: len };
    }

    function legPoint(lay, leg, u) {
        // along the leg at fraction u (0 toe .. 1 end)
        var along = leg.side === 0 ? lay.L * u : lay.L * (SW_DIV_ALONG / SW_LEN) * u;
        var lat = leg.side === 0 ? 0 : leg.side * lay.ratio * lay.L * u * u;
        return { sx: lay.p0.sx + lay.ux * along + lay.rx * lat, sy: lay.p0.sy + lay.uy * along + lay.ry * lat };
    }

    function strokeLeg(lay, leg) {
        var a = legPoint(lay, leg, 0);
        ctx.beginPath();
        ctx.moveTo(a.sx, a.sy);
        if (leg.side === 0) {
            var e = legPoint(lay, leg, 1);
            ctx.lineTo(e.sx, e.sy);
        } else {
            var c = legPoint(lay, { side: 0 }, 0.5 * (SW_DIV_ALONG / SW_LEN));
            var e2 = legPoint(lay, leg, 1);
            ctx.quadraticCurveTo(c.sx, c.sy, e2.sx, e2.sy);
        }
        ctx.stroke();
    }

    function drawSwitchLegs(item) {
        var geo = geomForSwitch(item);
        if (!geo) return;
        var lay = switchLayout(item, geo);
        if (!onScreen(lay.p0, lay.L + 30)) return;
        var state = Number(item.state);
        var active = isFinite(state) ? geo.legs[state] : null;
        ctx.lineCap = "round";
        ctx.lineJoin = "round";
        // inactive legs: thin and dim
        geo.legs.forEach(function (leg) {
            if (leg === active) return;
            ctx.strokeStyle = "rgba(14,20,16,0.7)";
            ctx.lineWidth = 4;
            strokeLeg(lay, leg);
            ctx.strokeStyle = "rgba(150,150,140,0.75)";
            ctx.lineWidth = 1.6;
            strokeLeg(lay, leg);
        });
        // active leg: bright green with a dark halo and an arrowhead pointing away from the toe
        if (active) {
            ctx.strokeStyle = "rgba(10,16,12,0.9)";
            ctx.lineWidth = 6;
            strokeLeg(lay, active);
            ctx.strokeStyle = "#5fe07a";
            ctx.lineWidth = 3.4;
            strokeLeg(lay, active);
            var e = legPoint(lay, active, 1);
            var dirx = lay.ux * (SW_DIV_ALONG / SW_LEN);
            var diry = lay.uy * (SW_DIV_ALONG / SW_LEN);
            if (active.side !== 0) {
                dirx += lay.rx * active.side * lay.ratio * 2;
                diry += lay.ry * active.side * lay.ratio * 2;
            } else {
                dirx = lay.ux;
                diry = lay.uy;
            }
            var dl = Math.hypot(dirx, diry) || 1;
            dirx /= dl;
            diry /= dl;
            var sz = 6;
            ctx.beginPath();
            ctx.moveTo(e.sx + dirx * sz * 0.9, e.sy + diry * sz * 0.9);
            ctx.lineTo(e.sx - dirx * sz * 0.5 - diry * sz * 0.8, e.sy - diry * sz * 0.5 + dirx * sz * 0.8);
            ctx.lineTo(e.sx - dirx * sz * 0.5 + diry * sz * 0.8, e.sy - diry * sz * 0.5 - dirx * sz * 0.8);
            ctx.closePath();
            ctx.fillStyle = "#5fe07a";
            ctx.strokeStyle = "rgba(10,16,12,0.9)";
            ctx.lineWidth = 1.5;
            ctx.stroke();
            ctx.fill();
        }
        // L / R letters at the branch tips once there is room for them
        if (view.zoom >= 10) {
            ctx.font = "bold 10px sans-serif";
            ctx.textAlign = "center";
            ctx.textBaseline = "middle";
            geo.legs.forEach(function (leg) {
                if (leg.side === 0) return;
                var tip = legPoint(lay, leg, 1);
                var tx = tip.sx + lay.rx * leg.side * 8 + lay.ux * 3;
                var ty = tip.sy + lay.ry * leg.side * 8 + lay.uy * 3;
                var txt = leg.side < 0 ? "L" : "R";
                ctx.lineWidth = 3;
                ctx.strokeStyle = "rgba(10,16,12,0.9)";
                ctx.strokeText(txt, tx, ty);
                ctx.fillStyle = leg === active ? "#5fe07a" : "#cfc9b8";
                ctx.fillText(txt, tx, ty);
            });
        }
    }

    // Compass heading of the toe -> frog direction; north is screen-up (so it turned 180 with the map).
    function switchCompass(geo) {
        var east = MAP_TURN_180 ? geo.fx : -geo.fx;
        var north = MAP_TURN_180 ? -geo.fy : geo.fy;
        var deg = (Math.atan2(east, north) * 180 / Math.PI + 360) % 360;
        var names = ["N", "NE", "E", "SE", "S", "SW", "W", "NW"];
        return names[Math.round(deg / 45) % 8] + " (" + Math.round(deg) + "\u00b0)";
    }

    // XZX-32: this was recomputed (O(S^2)) for every switch on every draw. Switch positions only change with a
    // new world object, so the groups are cached per world snapshot.
    var toeGroupsCache = { world: null, n: -1, groups: null };

    function switchToeGroups() {
        var world = shownWorld();
        var list = worldSwitches(world);
        if (toeGroupsCache.world === world && toeGroupsCache.n === list.length && toeGroupsCache.groups) {
            return toeGroupsCache.groups;
        }
        var groups = [];
        var seen = {};
        for (var i = 0; i < list.length; i++) {
            var a = list[i];
            if (!a || a.x == null || seen[a.id]) continue;
            var group = [a];
            for (var j = i + 1; j < list.length; j++) {
                var b = list[j];
                if (!b || b.x == null || seen[b.id]) continue;
                if (Math.hypot(a.x - b.x, a.y - b.y) < 80) group.push(b);
            }
            if (group.length > 1) {
                group.forEach(function (s) { seen[s.id] = true; });
                groups.push(group);
            }
        }
        toeGroupsCache = { world: world, n: list.length, groups: groups };
        return groups;
    }

    // At close zoom, slide coincident toe icons a short way along each switch's facing
    // so both stands are visible. The leg geometry stays on the true toe.
    function switchIconOffset(item) {
        if (!item || view.zoom < 11) return { dx: 0, dy: 0 };
        var groups = switchToeGroups();
        var amount = Math.max(8, Math.min(16, 8 + (view.zoom - 11) * 3));
        for (var g = 0; g < groups.length; g++) {
            var group = groups[g];
            var idx = -1;
            for (var i = 0; i < group.length; i++) if (group[i].id === item.id) idx = i;
            if (idx < 0) continue;
            var geo = geomForSwitch(item);
            if (geo) {
                var p0 = worldToScreen(geo.x, geo.y);
                var p1 = worldToScreen(geo.x + geo.fx * 200, geo.y + geo.fy * 200);
                var vx = p1.sx - p0.sx;
                var vy = p1.sy - p0.sy;
                var len = Math.hypot(vx, vy) || 1;
                return { dx: vx / len * amount, dy: vy / len * amount };
            }
            var ang = (idx / group.length) * Math.PI * 2;
            return { dx: Math.cos(ang) * amount, dy: Math.sin(ang) * amount };
        }
        return { dx: 0, dy: 0 };
    }

    function switchIconPos(item) {
        var p = worldToScreen(item.x, item.y);
        var o = switchIconOffset(item);
        return { sx: p.sx + o.dx, sy: p.sy + o.dy };
    }

    function distToSeg(px, py, ax, ay, bx, by) {
        var vx = bx - ax;
        var vy = by - ay;
        var len2 = vx * vx + vy * vy;
        var t = len2 < 1e-8 ? 0 : Math.max(0, Math.min(1, ((px - ax) * vx + (py - ay) * vy) / len2));
        return Math.hypot(px - (ax + t * vx), py - (ay + t * vy));
    }

    function distToQuad(px, py, a, c, e) {
        var best = Infinity;
        var prev = a;
        for (var i = 1; i <= 10; i++) {
            var t = i / 10;
            var u = 1 - t;
            var qx = u * u * a.sx + 2 * u * t * c.sx + t * t * e.sx;
            var qy = u * u * a.sy + 2 * u * t * c.sy + t * t * e.sy;
            var d = distToSeg(px, py, prev.sx, prev.sy, qx, qy);
            if (d < best) best = d;
            prev = { sx: qx, sy: qy };
        }
        return best;
    }

    // Distance in CSS px from (sx, sy) to the drawn switch glyph (nudged icon + legs).
    function switchHitDist(item, sx, sy) {
        if (item.x == null || item.y == null) return Infinity;
        var p = switchIconPos(item);
        var best = Math.hypot(sx - p.sx, sy - p.sy);
        if (!showSwitchLegs) return best;
        var geo = geomForSwitch(item);
        if (!geo) return best;
        var lay = switchLayout(item, geo);
        best = Math.min(best, Math.hypot(sx - lay.p0.sx, sy - lay.p0.sy));
        geo.legs.forEach(function (leg) {
            if (leg.side === 0) {
                var e = legPoint(lay, leg, 1);
                best = Math.min(best, distToSeg(sx, sy, lay.p0.sx, lay.p0.sy, e.sx, e.sy));
            } else {
                var c = legPoint(lay, { side: 0 }, 0.5 * (SW_DIV_ALONG / SW_LEN));
                var e2 = legPoint(lay, leg, 1);
                best = Math.min(best, distToQuad(sx, sy, lay.p0, c, e2));
            }
        });
        return best;
    }

    function switchHitTol() {
        return Math.max(8, iconSize("switch") / 2 + 3);
    }

    function drawSwitchHighlight(item, strong) {
        var geo = geomForSwitch(item);
        var p = switchIconPos(item);
        ctx.save();
        ctx.lineCap = "round";
        ctx.lineJoin = "round";
        if (strong && showSwitchLegs && geo) {
            var lay = switchLayout(item, geo);
            ctx.strokeStyle = "rgba(10, 16, 12, 0.85)";
            ctx.lineWidth = 8;
            geo.legs.forEach(function (leg) { strokeLeg(lay, leg); });
            ctx.strokeStyle = "#fff4b0";
            ctx.lineWidth = 3.6;
            geo.legs.forEach(function (leg) { strokeLeg(lay, leg); });
        }
        ctx.beginPath();
        ctx.arc(p.sx, p.sy, iconSize("switch") / 2 + (strong ? 7 : 5), 0, Math.PI * 2);
        ctx.strokeStyle = strong ? "#fff4b0" : "rgba(255, 244, 176, 0.55)";
        ctx.lineWidth = strong ? 2.5 : 1.5;
        ctx.stroke();
        ctx.restore();
    }

    function switchSummary(item) {
        var geo = geomForSwitch(item);
        var kind = "Switch";
        var face = "";
        var route = item.state == null ? "" : "state " + item.state;
        if (geo) {
            kind = geo.kind === "threeway" ? "3-way" : (geo.kind === "left" ? "Left-hand" : "Right-hand");
            face = switchCompass(geo);
            var st = Number(item.state);
            if (isFinite(st) && geo.legs[st]) route = geo.legs[st].name;
        }
        return { kind: kind, face: face, route: route };
    }

    function hitLabel(hit) {
        var item = hit.item;
        if (hit.kind === "switch") {
            var s = switchSummary(item);
            return s.kind + (s.face ? " · " + s.face : "") + (s.route ? " · " + s.route : "");
        }
        if (hit.kind === "engine") return "Loco · " + (frameName(item, labelOf(item.type) || "engine")) + (item.number != null && item.number !== "" ? " " + item.number : "") + " · " + brakeText(item);
        if (hit.kind === "car") return "Car · " + (customName(item) || labelOf(item.type) || gameLabel(item) || "freight") + " · " + brakeText(item);
        if (hit.kind === "player") return "Player · " + (labelOf(item.name) || "player");
        return (hit.kind === "industry" ? "Industry" : "Facility") + " · " + (labelOf(item.name || item.kind || item["class"]) || hit.kind);
    }

    var chooserEl = document.getElementById("chooser");
    var chooserBody = document.getElementById("chooser-body");

    function hideChooser() {
        hoverHit = null;
        chooserHits = null;
        if (chooserEl) chooserEl.hidden = true;
        if (chooserBody) chooserBody.textContent = "";
    }

    function placeChooser(clientX, clientY) {
        if (!chooserEl) return;
        var pad = 12;
        var w = chooserEl.offsetWidth || 280;
        var h = chooserEl.offsetHeight || 160;
        var vw = window.innerWidth || view.w;
        var vh = window.innerHeight || (view.h + 48);
        var left = Math.max(pad, Math.min((clientX || pad) + 12, vw - w - pad));
        var top = Math.max(56, Math.min((clientY || 56) + 12, vh - h - pad));
        chooserEl.style.left = left + "px";
        chooserEl.style.top = top + "px";
        chooserEl.style.right = "auto";
    }

    function openChooser(hits, ev) {
        if (!chooserEl || !chooserBody) return openHit(hits[0]);
        chooserHits = hits;
        hoverHit = null;
        panel.hidden = true;
        selection = null;
        chooserBody.textContent = "";
        hits.forEach(function (hit) {
            var btn = document.createElement("button");
            btn.type = "button";
            btn.className = "pick";
            var title = document.createElement("strong");
            var detail = document.createElement("span");
            if (hit.kind === "switch") {
                var s = switchSummary(hit.item);
                title.textContent = s.kind;
                detail.textContent = (s.face ? s.face + " · " : "") + s.route;
            } else if (hit.kind === "engine" || hit.kind === "car") {
                var cn = customName(hit.item);
                title.textContent = (hit.kind === "engine" ? "Loco · " + frameName(hit.item, labelOf(hit.item.type) || "engine") + (hit.item.number != null && hit.item.number !== "" ? " " + hit.item.number : "")
                    : "Car · " + (cn || labelOf(hit.item.type) || gameLabel(hit.item) || "freight"));
                detail.textContent = brakeText(hit.item) + (cn && gameLabel(hit.item) ? " · game: " + gameLabel(hit.item) : "");
            } else {
                title.textContent = hitLabel(hit);
                detail.textContent = "";
            }
            btn.appendChild(title);
            if (detail.textContent) btn.appendChild(detail);
            btn.addEventListener("mouseenter", function () {
                hoverHit = hit;
                dirty = true;
                draw();
            });
            btn.addEventListener("mouseleave", function () {
                if (hoverHit === hit) hoverHit = null;
                dirty = true;
                draw();
            });
            btn.addEventListener("click", function () {
                hideChooser();
                openHit(hit);
            });
            chooserBody.appendChild(btn);
        });
        chooserEl.hidden = false;
        placeChooser(ev && ev.clientX, ev && ev.clientY);
        dirty = true;
        draw();
    }

    function openHit(hit) {
        if (!hit) return;
        // facilities carry their own kind (water, sand, coal, firewood); keep it before tagging the hit kind
        if (hit.kind === "facility" && hit.item.kind && hit.item.kind !== "facility") hit.item.facility_kind = hit.item.kind;
        hit.item.kind = hit.kind === "unloader" ? "unload" : hit.kind;   // XZX-64: unload points keep kind "unload"
        if (hit.kind === "switch") openSwitch(hit.item);
        else if (hit.kind === "engine") openEngine(hit.item);
        else if (hit.kind === "car") openCar(hit.item);
        else if (hit.kind === "industry") openIndustry(hit.item);
        else if (hit.kind === "facility") openFacility(hit.item);
        else if (hit.kind === "loader" || hit.kind === "unloader") openLoader(hit.item);
        else openPlayer(hit.item);
        // XZX-39: clicking a train that has a route focuses that route (only on a user pick, not on refresh)
        if ((hit.kind === "engine" || hit.kind === "car") && routeUI && routeUI.focusTrain) routeUI.focusTrain(hit.item.id);
    }

    function openPlayer(item) {
        openInfo(labelOf(item.name) || "Player", item, function () {
            addFollowButton(panelBody, "player", item);
        }, true);
    }

    function collectHits(sx, sy) {
        var world = shownWorld();
        if (!world) return [];
        var hits = [];
        var switchTol = switchHitTol();
        if (layerOn("switches")) worldSwitches(world).forEach(function (item) {
            var d = switchHitDist(item, sx, sy);
            if (d <= switchTol) hits.push({ kind: "switch", item: item, d: d });
        });
        (world.frames || []).forEach(function (item) {
            if (item.x == null || item.y == null) return;
            if (!layerOn(item.loco ? "locos" : "cars")) return;
            var p = worldToScreen(item.x, item.y);
            var kind = item.loco ? "engine" : "car";
            var r = hitRadius(item.loco ? "loco" : "car", item.loco ? 14 : 9);
            var d = Math.hypot(p.sx - sx, p.sy - sy);
            if (d <= r) hits.push({ kind: kind, item: item, d: d });
        });
        hits.sort(function (a, b) { return a.d - b.d; });
        return hits;
    }

    function drawMarkers() {
        var world = shownWorld();
        if (!world) return;
        (world.industries || []).forEach(function (item) {
            if (item.x == null || item.y == null) return;
            if (!layerOn(industryLayer(item))) return;
            var p = worldToScreen(item.x, item.y);
            if (!onScreen(p, 40)) return;
            if (!drawIcon(markerKey(item), "industry", p.sx, p.sy, 0, false)) dot(item.x, item.y, "#7d9a6a", 5);
        });
        dedupedFacilities(world).forEach(function (item) {
            if (!layerOn("facilities")) return;
            var p = worldToScreen(item.x, item.y);
            if (!onScreen(p, 40)) return;
            if (!drawIcon(markerKey(item), "facility", p.sx, p.sy, 0, false)) dot(item.x, item.y, "#6a8caf", 4);
        });
        (world.turntables || []).forEach(function (item) {
            if (item.x == null || item.y == null) return;
            if (!layerOn("turntables")) return;
            // XZX-62: draw the pit at its real size with the deck at its real angle (RROx drew a circle of the
            // turntable radius and the deck as a rail across it). Falls back to the old icon if no geometry.
            var g = null;
            try { g = turntableGeom(item); } catch (e) { g = null; }
            if (g && drawTurntable(g)) return;
            var p = worldToScreen(item.x, item.y);
            if (!onScreen(p, 40)) return;
            if (!drawIcon("turntable", "turntable", p.sx, p.sy, 0, false)) dot(item.x, item.y, "#9a8f6a", 5);
        });
        if (showSwitchLegs && layerOn("switches")) {
            worldSwitches(world).forEach(function (item) {
                if (item.x == null || item.y == null) return;
                try { drawSwitchLegs(item); } catch (e) {}
            });
        }
        // Cars first so locomotives are drawn on top of them.
        (world.frames || []).filter(function (f) { return !f.loco && layerOn("cars"); }).forEach(function (item) {
            if (item.x == null || item.y == null) return;
            var p = worldToScreen(item.x, item.y);
            if (!onScreen(p, 30)) return;
            if (carStyle === "type") {
                drawCarBody(item, p, activeTint(item));
                return;
            }
            var h = sideHeading(item);
            var key = /box|covered|reefer|stock/i.test(String(item.type || "") + " " + String(item["class"] || "")) ? "boxcar" : "wagon";
            var bt = activeTint(item);
            if (bt && iconChoice !== "dots") brakeHalo(p.sx, p.sy, iconSize("car") / 2 + 2, bt);
            if (!drawIcon(key, "car", p.sx, p.sy, h.rot, h.flip, bt)) {
                if (bt) brakeHalo(p.sx, p.sy, 5.5, bt);
                dot(item.x, item.y, bt ? mixHex("#8aa0a8", bt) : "#8aa0a8", 3);
            }
        });
        (world.frames || []).filter(function (f) { return f.loco && layerOn("locos"); }).forEach(function (item) {
            if (item.x == null || item.y == null) return;
            var p = worldToScreen(item.x, item.y);
            if (!onScreen(p, 30)) return;
            if (iconChoice !== "dots") {
                // the Settings loco colour stays visible as a ring behind the icon
                var r = iconSize("loco") / 2 + 1;
                ctx.beginPath();
                ctx.fillStyle = colorWithAlpha(colors.locos, 0.35);
                ctx.strokeStyle = colors.locos;
                ctx.lineWidth = 2;
                ctx.arc(p.sx, p.sy, r, 0, Math.PI * 2);
                ctx.fill();
                ctx.stroke();
            }
            var h = sideHeading(item);
            var lt = activeTint(item);
            if (lt && iconChoice !== "dots") brakeHalo(p.sx, p.sy, iconSize("loco") / 2 + 4, lt);
            if (!drawIcon("locomotive", "loco", p.sx, p.sy, h.rot, h.flip, lt)) {
                if (lt) brakeHalo(p.sx, p.sy, 9, lt);
                ctx.beginPath();
                ctx.fillStyle = lt ? mixHex(colors.locos, lt) : colors.locos;
                ctx.arc(p.sx, p.sy, 6, 0, Math.PI * 2);
                ctx.fill();
            }
        });
        worldSwitches(world).forEach(function (item) {
            if (item.x == null || item.y == null) return;
            if (!layerOn("switches")) return;
            var p = switchIconPos(item);
            if (!onScreen(p, 20)) return;
            var size = iconSize("switch");
            if (drawIcon("switch", "switch", p.sx, p.sy, 0, false)) {
                // small dot in the Settings switch colour (the route itself is drawn by drawSwitchLegs)
                var dr = Math.max(2.5, size * 0.17);
                var dx = p.sx + (MAP_TURN_180 ? -1 : 1) * size * 0.32;
                var dy = p.sy - (MAP_TURN_180 ? -1 : 1) * size * 0.32;
                ctx.beginPath();
                ctx.arc(dx, dy, dr + 1, 0, Math.PI * 2);
                ctx.fillStyle = "rgba(20,26,22,0.9)";
                ctx.fill();
                ctx.beginPath();
                ctx.arc(dx, dy, dr, 0, Math.PI * 2);
                ctx.fillStyle = colors.switches;
                ctx.fill();
                return;
            }
            ctx.save();
            ctx.translate(p.sx, p.sy);
            ctx.rotate(Math.PI / 4);
            ctx.fillStyle = colors.switches;
            ctx.fillRect(-5, -5, 10, 10);
            ctx.restore();
        });
        (world.players || []).forEach(function (item) {
            if (item.x == null || item.y == null) return;
            if (!layerOn("players")) return;
            var p = worldToScreen(item.x, item.y);
            if (!onScreen(p, 30)) return;
            var yaw = Number(item.yaw) || 0;
            var hd = headingScreen(yaw);
            var dx = hd.dx;
            var dy = hd.dy;
            // the arrow icon points up; rotate it clockwise from up to the nose direction
            if (drawIcon("player", "player", p.sx, p.sy, Math.atan2(dx, -dy), false)) return;
            ctx.beginPath();
            ctx.fillStyle = "#f4f1ea";
            ctx.arc(p.sx, p.sy, 6, 0, Math.PI * 2);
            ctx.fill();
            ctx.beginPath();
            ctx.strokeStyle = "#f4f1ea";
            ctx.lineWidth = 2;
            ctx.moveTo(p.sx, p.sy);
            ctx.lineTo(p.sx + dx * 14, p.sy + dy * 14);
            ctx.stroke();
        });
        function ringFrame(hit, strong) {
            if (!hit.item || hit.item.x == null) return;
            var fp = worldToScreen(hit.item.x, hit.item.y);
            ctx.beginPath();
            ctx.arc(fp.sx, fp.sy, iconSize(hit.kind === "engine" ? "loco" : "car") / 2 + (strong ? 8 : 5), 0, Math.PI * 2);
            ctx.strokeStyle = strong ? "#fff4b0" : "rgba(255, 244, 176, 0.55)";
            ctx.lineWidth = strong ? 2.5 : 1.5;
            ctx.stroke();
        }
        if (chooserHits) {
            chooserHits.forEach(function (hit) {
                var strong = !!(hoverHit && hoverHit.item && hoverHit.item.id === hit.item.id);
                if (hit.kind === "switch") drawSwitchHighlight(hit.item, strong);
                else if (hit.kind === "engine" || hit.kind === "car") ringFrame(hit, strong);
            });
        } else if (hoverHit && hoverHit.kind === "switch") {
            drawSwitchHighlight(hoverHit.item, true);
        }
        if (selection && selection.x != null) {
            var s = selection.kind === "switch" ? switchIconPos(selection) : worldToScreen(selection.x, selection.y);
            ctx.beginPath();
            ctx.strokeStyle = "#ffffff";
            ctx.lineWidth = 1.5;
            ctx.arc(s.sx, s.sy, iconChoice === "dots" ? 12 : Math.max(12, iconSize(selection.kind === "switch" ? "switch" : "industry") / 2 + 5), 0, Math.PI * 2);
            ctx.stroke();
        }
        if (follow && followTarget && (followTarget.kind === "frame" || followTarget.id != null)) {
            var ft = followItem();
            if (ft && ft.x != null) {
                var fp = worldToScreen(ft.x, ft.y);
                ctx.save();
                ctx.setLineDash([4, 3]);
                ctx.beginPath();
                ctx.arc(fp.sx, fp.sy, 18, 0, Math.PI * 2);
                ctx.strokeStyle = "#7fd3ff";
                ctx.lineWidth = 2;
                ctx.stroke();
                ctx.restore();
            }
        }
        drawFlash();
    }

    // Menu and grace snapshots carry empty lists. Keep drawing the last live
    // markers for the same level so they do not blink out at every load.
    function shownWorld() {
        if (world && (world.in_menu || world.grace) && lastLive && (!world.level || world.level === lastLive.level)) return lastLive;
        return world;
    }

    // One synchronous pass: nothing is awaited between the clear and the last stroke,
    // and each stage is isolated so a throw in one cannot leave the rest blank.
    function draw() {
        if (!dirty) return;
        dirty = false;
        ctx.clearRect(0, 0, view.w, view.h);
        ctx.fillStyle = themeIsLight() ? "#e4dfd2" : "#1c241c";
        ctx.fillRect(0, 0, view.w, view.h);
        var failed = null;
        [drawGround, drawTracks, drawRoutePath, drawMarkers, drawLoaders, drawRouteMarks].forEach(function (stage) {
            ctx.save();
            try { stage(); } catch (e) { failed = e; }
            ctx.restore();
        });
        if (failed) setStatus("Map draw failed: " + failed.message);
    }

    function features() {
        return (world && world.features) || {};
    }

    function canCommand() {
        return world && world.host !== false && !world.in_menu && !world.grace && liveOk();
    }

    function nearest(list, sx, sy, limit) {
        var best = null;
        var bestD = limit;
        (list || []).forEach(function (item) {
            if (item.x == null || item.y == null) return;
            var p = worldToScreen(item.x, item.y);
            var d = Math.hypot(p.sx - sx, p.sy - sy);
            if (d < bestD) {
                best = item;
                bestD = d;
            }
        });
        return best;
    }

    function hitAt(sx, sy) {
        var hits = collectHits(sx, sy);
        var switches = hits.filter(function (h) { return h.kind === "switch"; });
        // Rolling stock: the nearest one wins; others only join when they sit within 6 px of it (stacked cars).
        var rolling = hits.filter(function (h) { return h.kind === "engine" || h.kind === "car"; });
        if (rolling.length) {
            var best = rolling[0].d;
            rolling = rolling.filter(function (h) { return h.d <= best + 6; }).slice(0, 10);
        }
        if (switches.length + rolling.length > 1) {
            return { many: switches.concat(rolling).sort(function (a, b) { return a.d - b.d; }) };
        }
        if (switches.length === 1) return switches[0];
        if (rolling.length === 1) return rolling[0];
        var found = layerOn("players") ? nearest(world && world.players, sx, sy, hitRadius("player", 14)) : null;
        if (found) return { kind: "player", item: found };
        // XZX-46: crane markers (loader layer) win over the industry they belong to
        found = loadersUI ? loadersUI.hit(sx, sy, hitRadius("industry", 10)) : null;
        if (found) return { kind: "loader", item: found };
        // XZX-64: unload points, also ahead of the industry they belong to
        found = loadersUI && loadersUI.hitUnload ? loadersUI.hitUnload(sx, sy, hitRadius("industry", 11)) : null;
        if (found) return { kind: "unloader", item: found };
        found = nearest(((world && world.industries) || []).filter(function (it) { return layerOn(industryLayer(it)); }), sx, sy, hitRadius("industry", 12));
        if (found) return { kind: "industry", item: found };
        found = layerOn("facilities") ? nearest(world && world.facilities, sx, sy, hitRadius("facility", 12)) : null;
        if (found) return { kind: "facility", item: found };
        return null;
    }

    function addRow(parent, name, value) {
        var row = document.createElement("div");
        row.className = "row";
        var a = document.createElement("span");
        var b = document.createElement("span");
        a.textContent = name;
        b.textContent = value == null || value === "" ? "—" : String(value);
        row.appendChild(a);
        row.appendChild(b);
        parent.appendChild(row);
        return b;
    }

    var brakeRowEl = null;  // value span of the open car/loco "Brake" row, kept live by refreshSelection
    var brakeUi = null;     // {id, btn, train, result, busy} for the open car's brake toggle
    var uncoupleUi = null;  // {id, front, rear, result, why, busy}
    var tonnageEl = null;   // train tonnage line in the open car/loco popup
    var physicsEl = null;   // XZX-28: grade / TE / max grade / lead lines under it
    var consistUncoupleMsg = "";
    var suppliesEl = null;  // container of the supply bars, rebuilt by refreshSelection

    function fmtAmt(v) {
        var n = Number(v);
        if (!isFinite(n)) return "—";
        return Math.abs(n) >= 100 ? String(Math.round(n)) : String(Math.round(n * 10) / 10);
    }

    // Level bar: label, filled track, "cur / max (NN%)". Red under 15%. A missing value is a dash with no bar.
    function addBar(parent, label, cur, max) {
        var row = document.createElement("div");
        row.className = "bar-row";
        var head = document.createElement("div");
        head.className = "bar-head";
        var a = document.createElement("span");
        var b = document.createElement("span");
        a.textContent = label;
        var c = cur == null ? NaN : Number(cur);
        var m = max == null ? NaN : Number(max);
        var track = document.createElement("div");
        track.className = "bar";
        var fill = document.createElement("i");
        track.appendChild(fill);
        if (!isFinite(c)) {
            b.textContent = "—";
            fill.style.width = "0%";
        } else if (isFinite(m) && m > 0) {
            var pct = Math.max(0, Math.min(1, c / m));
            b.textContent = fmtAmt(c) + " / " + fmtAmt(m) + " (" + Math.round(pct * 100) + "%)";
            fill.style.width = Math.round(pct * 100) + "%";
            if (pct < 0.15) row.className += " low";
        } else {
            b.textContent = fmtAmt(c);
            fill.style.width = "0%";
        }
        head.appendChild(a);
        head.appendChild(b);
        row.appendChild(head);
        row.appendChild(track);
        parent.appendChild(row);
        return row;
    }

    // The tender that belongs to a loco: a coupled tender frame first, then a tender frame parked right next to it,
    // then the loco's own tender component. Returns { data, via } or null.
    function tenderFor(item) {
        var w = shownWorld();
        var frames = (w && w.frames) || [];
        function isTenderFrame(f) { return f && (f.is_tender || /tender/i.test(String(f.type || "") + " " + String(f["class"] || ""))); }
        var linked = null;
        [item.coupled_front, item.coupled_rear].forEach(function (id) {
            if (!id || linked) return;
            for (var i = 0; i < frames.length; i++) if (frames[i].id === id && isTenderFrame(frames[i])) linked = frames[i];
        });
        if (!linked && item.loco) {
            var bestD = 1500;
            frames.forEach(function (f) {
                if (f === item || !isTenderFrame(f) || f.x == null || item.x == null) return;
                var d = Math.hypot(f.x - item.x, f.y - item.y);
                if (d < bestD) { bestD = d; linked = f; }
            });
        }
        if (linked && linked.tender) return { data: linked.tender, via: "tender car " + (frameName(linked, linked.type) || "") };
        if (item.tender) return { data: item.tender, via: "on loco" };
        return null;
    }

    function fuelWord(item) {
        var t = Number(item.fuel_type);
        if (t === 1) return "Coal";
        if (t === 2) return "Firewood";
        return "";
    }

    // Sand, water and fuel for a loco (or a tender car) into container el. Missing fields show dashes.
    function renderSupplies(item, el) {
        el.textContent = "";
        var h = document.createElement("h3");
        h.textContent = "Supplies";
        el.appendChild(h);
        var boiler = item.boiler || {};
        var fuelLabel = fuelWord(item);
        if (item.loco) {
            addBar(el, "Sand", item.sand && item.sand.amount, item.sand && item.sand.max);
            addBar(el, "Boiler water", boiler.water, boiler.water_max);
            // XZX-47: Fill water (host / full control, loco stopped; two clicks)
            if (window.RailWater) {
                try {
                    var hasTender = !!tenderFor(item);
                    window.RailWater.addFillButton(el, item, {
                        document: document, sendCommand: sendCommand, later: function (f, ms) { setTimeout(f, ms); },
                        ctx: function () {
                            var live = frameById(item.id) || item;
                            var role = autopilotUI && autopilotUI.role ? autopilotUI.role() : { local: true, role: "full" };
                            return { features: features(), canCommand: canCommand(), hasTender: hasTender,
                                canControl: !!(role && (role.local || role.role === "full")), speed: live.speed };
                        },
                    });
                } catch (e) {}
            }
            addBar(el, "Firebox fuel" + (fuelLabel ? " (" + fuelLabel + ")" : ""), boiler.fuel, boiler.fuel_max);
        } else if (item.sand) {
            addBar(el, "Sand", item.sand.amount, item.sand.max);
        }
        var tender = item.loco ? tenderFor(item) : (item.tender ? { data: item.tender, via: "this car" } : null);
        var td = tender ? tender.data : {};
        // A tank engine has no tender: once the export carries the new fields, hide the empty tender rows.
        var newExport = Object.prototype.hasOwnProperty.call(item, "is_tender");
        if (tender || !newExport) {
            addBar(el, "Tender water", td.water, td.water_max);
            addBar(el, "Tender fuel" + (fuelLabel ? " (" + fuelLabel + ")" : ""), td.fuel, td.fuel_max);
        }
        var note = document.createElement("p");
        note.className = "note small";
        note.textContent = tender ? "Tender: " + tender.via + ". Amounts are in game units." : (item.loco ? (newExport ? "No tender (tank engine). Amounts are in game units." : "No tender data yet. Amounts are in game units.") : "Amounts are in game units.");
        el.appendChild(note);
    }

    // Name row with a pencil: edit, save, clear back to the game name.
    function addNameRow(item, reopen) {
        var wrap = document.createElement("div");
        wrap.className = "name-block";
        function view() {
            wrap.textContent = "";
            var row = document.createElement("div");
            row.className = "row";
            var a = document.createElement("span");
            a.textContent = "Name";
            var b = document.createElement("span");
            b.textContent = frameName(item, "—") || "—";
            var pencil = document.createElement("button");
            pencil.type = "button";
            pencil.className = "icon-btn";
            pencil.textContent = "\u270E";
            pencil.title = namesState === "ok" ? "Edit name" : "Name editing needs the map server restarted (map.bat)";
            pencil.setAttribute("aria-label", "Edit name");
            pencil.disabled = namesState !== "ok";
            pencil.addEventListener("click", edit);
            b.appendChild(pencil);
            row.appendChild(a);
            row.appendChild(b);
            wrap.appendChild(row);
            if (customName(item)) {
                var g = document.createElement("div");
                g.className = "game-name";
                g.textContent = "Game name: " + (gameLabel(item) || "—");
                wrap.appendChild(g);
            }
            if (renameNotes[item.id]) {
                var rn = document.createElement("div");
                rn.className = "game-name" + (renameNotes[item.id].ok ? "" : " bad");
                rn.textContent = renameNotes[item.id].text;
                wrap.appendChild(rn);
            }
            if (namesState === "off") {
                var off = document.createElement("div");
                off.className = "game-name";
                off.textContent = "Restart map.bat to turn on name editing.";
                wrap.appendChild(off);
            }
        }
        function edit() {
            wrap.textContent = "";
            var box = document.createElement("div");
            box.className = "name-edit";
            var input = document.createElement("input");
            input.type = "text";
            input.maxLength = 40;
            input.value = customName(item) || gameLabel(item);
            input.placeholder = gameLabel(item) || "Name";
            var msg = document.createElement("div");
            msg.className = "game-name";
            msg.textContent = "Up to 40 characters. Saved on this PC; tick the box to rename it in the game too.";
            // In-game rename: host only, needs the RRWorld build that lists features.rename.
            var gameRow = document.createElement("label");
            gameRow.className = "check";
            var gameBox = document.createElement("input");
            gameBox.type = "checkbox";
            gameBox.checked = false;
            var gameCap = document.createElement("span");
            gameCap.textContent = "Also rename in game (host only)";
            gameRow.appendChild(gameBox);
            gameRow.appendChild(gameCap);
            var numRow = document.createElement("label");
            numRow.className = "check";
            var numCap = document.createElement("span");
            numCap.textContent = "Number in game";
            var numInput = document.createElement("input");
            numInput.type = "text";
            numInput.maxLength = 40;
            numInput.value = labelOf(item.number);
            numRow.appendChild(numCap);
            numRow.appendChild(numInput);
            numRow.hidden = true;
            var gameWhy = "";
            if (!canCommand()) gameWhy = "Only while you host a loaded world.";
            else if (features().rename !== true) gameWhy = "Restart the game onto the new RRWorld build first.";
            gameBox.disabled = !!gameWhy;
            gameRow.title = gameWhy || "Sends rename_frame to RRWorld when you press Save.";
            if (gameWhy) gameCap.textContent += " - " + gameWhy;
            gameBox.addEventListener("change", function () { numRow.hidden = !gameBox.checked; });
            var actions = document.createElement("div");
            actions.className = "actions";
            function mk(text, fn) {
                var btn = document.createElement("button");
                btn.type = "button";
                btn.textContent = text;
                btn.addEventListener("click", fn);
                actions.appendChild(btn);
                return btn;
            }
            function commit(text) {
                msg.textContent = "Saving…";
                var wantGame = gameBox.checked && !gameBox.disabled;
                var oldKey = nameKey(item);
                var clean = String(text == null ? "" : text).trim();
                var args = { id: item.id };
                if (wantGame && clean) args.name = clean;   // "Use game name" never blanks the in-game name
                if (wantGame && numInput.value.trim() !== labelOf(item.number)) args.number = numInput.value.trim();
                saveName(item, text).then(function () {
                    if (!wantGame || (args.name === undefined && args.number === undefined)) {
                        reopen(item);
                        return;
                    }
                    msg.textContent = "Map name saved. Renaming in game…";
                    return sendCommand("rename_frame", args, {
                        timeoutMs: 8000,
                        onAck: function (ev) {
                            if (ev && ev.ok) {
                                renameNotes[item.id] = { ok: true, text: "In game: " + (ev.msg || "renamed") };
                                renameFollows.push({ id: item.id, oldKey: oldKey, name: args.name, number: args.number, until: Date.now() + 15000 });
                            } else {
                                renameNotes[item.id] = { ok: false, text: ev ? "Game rename failed: " + (ev.msg || "no reason") : "No answer from the game in 8 s. Is RRWorld running and are you the host?" };
                            }
                            if (selection && selection.id === item.id && !panel.contains(document.activeElement)) reopen(frameById(item.id) || item);
                        },
                    }).then(function (sent) {
                        if (sent) reopen(item);
                    });
                }).catch(function (e) { msg.textContent = "Not saved: " + e.message; });
            }
            mk("Save", function () { commit(input.value); });
            mk("Use game name", function () { commit(""); });
            mk("Cancel", function () { view(); });
            input.addEventListener("keydown", function (ev) {
                if (ev.key === "Enter") commit(input.value);
                else if (ev.key === "Escape") view();
            });
            box.appendChild(input);
            box.appendChild(gameRow);
            box.appendChild(numRow);
            box.appendChild(actions);
            box.appendChild(msg);
            wrap.appendChild(box);
            if (input.focus) input.focus();
        }
        view();
        panelBody.appendChild(wrap);
        return wrap;
    }

    function clearPanel() {
        hideChooser();
        panel.hidden = true;
        panelBody.textContent = "";
        selection = null;
        followUi = null;
        renderConsist();
        renderLists();
        dirty = true;
    }

    function showPanel(title) {
        followUi = null;
        brakeRowEl = null;
        brakeUi = null;
        suppliesEl = null;
        hideChooser();
        panel.hidden = false;
        panelTitle.textContent = title;
        panelBody.textContent = "";
    }

    // opts.onAck(ev) gets the ack event, or null on timeout. Returns the server reply, or null.
    async function sendCommand(cmd, args, opts) {
        opts = opts || {};
        if (!canCommand()) {
            setHint("Commands wait until you are hosting a loaded world.");
            if (opts.onAck) opts.onAck({ ok: false, msg: "not hosting a loaded world" });
            return null;
        }
        var res = await fetch("/api/command", {
            method: "POST",
            headers: { "Content-Type": "application/json" },
            body: JSON.stringify({ cmd: cmd, args: args }),
        });
        var body = await res.json();
        if (!res.ok) {
            if (!opts.quiet) setHint(body.error || "Command was refused.");
            if (opts.onAck) opts.onAck({ ok: false, msg: body.error || "refused by the map server" });
            return null;
        }
        // XZX-48: background sends (curve profile) neither take the one ack slot nor touch the hint line
        if (opts.quiet) return body;
        pending = {
            id: body.id,
            cmd: cmd,
            boot: world && world.boot_id,
            until: Date.now() + (opts.timeoutMs || 4000),
            onAck: opts.onAck || null,
        };
        setHint("Sent " + cmd + " id " + body.id + ".");
        return body;
    }

    function slider(parent, name, min, max, step, value, onCommit) {
        var label = document.createElement("label");
        label.className = "slider";
        var cap = document.createElement("span");
        cap.textContent = name;
        var input = document.createElement("input");
        input.type = "range";
        input.min = String(min);
        input.max = String(max);
        input.step = String(step);
        input.value = String(value == null ? 0 : value);
        var num = document.createElement("span");
        num.textContent = input.value;
        input.addEventListener("input", function () { num.textContent = input.value; });
        input.addEventListener("change", function () { onCommit(Number(input.value)); });
        label.appendChild(cap);
        label.appendChild(input);
        label.appendChild(num);
        parent.appendChild(label);
    }

    // Row with a cargo icon: "Lumber 3 / 8 (partial)". No freight type (or None) reads "Empty".
    function addCargoRow(parent, label, freight, amount, max, extra) {
        var row = document.createElement("div");
        row.className = "row cargo";
        var a = document.createElement("span");
        a.textContent = label;
        var b = document.createElement("span");
        var none = !freight || freight === "None";
        if (!none) b.appendChild(cargoIconEl(freight));
        var txt = none ? (Number(amount) > 0 ? "Unknown cargo " + fmtAmt(amount) : "Empty") : freightLabel(freight) + " " + fmtAmt(amount);
        if (!none || Number(amount) > 0) {
            if (max != null && isFinite(Number(max)) && Number(max) > 0) txt += " / " + fmtAmt(max);
        }
        if (extra && !(none && extra === "empty")) txt += " (" + extra + ")";
        b.appendChild(document.createTextNode(txt));
        row.appendChild(a);
        row.appendChild(b);
        parent.appendChild(row);
        return row;
    }

    function openSwitch(item) {
        selection = item;
        showPanel(labelOf(item.class) || "Switch");
        var geo = geomForSwitch(item);
        var state = Number(item.state);
        if (geo) {
            var handed = geo.kind === "threeway" ? "3-way" : (geo.kind === "left" ? "Left-hand" : "Right-hand");
            addRow(panelBody, "Type", handed);
            addRow(panelBody, "Points face", switchCompass(geo));
            var divs = geo.legs.filter(function (l) { return l.side !== 0; }).map(function (l) { return l.side < 0 ? "left" : "right"; });
            addRow(panelBody, "Branch side", divs.join(" + "));
            var now = isFinite(state) ? geo.legs[state] : null;
            addRow(panelBody, "Set to", now ? now.name : "unknown (state " + item.state + ")");
            geo.legs.forEach(function (leg, i) {
                var key = i === 0 ? "start1" : "end" + i;
                var link = geo.connections["end" + (i + 1)];
                addRow(panelBody, "State " + i, leg.name + (link ? "" : " (not connected)"));
            });
        } else {
            addRow(panelBody, "Orientation", "waiting for track data");
        }
        addRow(panelBody, "State", item.state);
        addRow(panelBody, "Max", item.max_state);
        var next = 0;
        if (item.state != null && item.max_state != null) {
            next = (Number(item.state) + 1) % (Number(item.max_state) + 1);
        } else if (Number(item.state) === 0) {
            next = 1;
        }
        var btn = document.createElement("button");
        btn.type = "button";
        var nextLeg = geo && geo.legs[next];
        btn.textContent = "Set state " + next + (nextLeg ? " (" + nextLeg.name + ")" : "");
        btn.disabled = !canCommand() || features().switches === false;
        btn.addEventListener("click", function () {
            sendCommand("switch", { id: item.id, state: next });
        });
        var actions = document.createElement("div");
        actions.className = "actions";
        actions.appendChild(btn);
        panelBody.appendChild(actions);
        dirty = true;
    }

    function openEngine(item) {
        selection = item;
        showPanel(frameName(item, prettyType(item) || "Locomotive"));
        addNameRow(item, openEngine);
        addFollowButton(panelBody, "frame", item);
        brakeRowEl = addRow(panelBody, "Brake applied", Math.round(brakeFrac(item) * 100) + "%");
        addRow(panelBody, "Number", item.number);
        addRow(panelBody, "Type", item.type || item.class);
        addRow(panelBody, "Speed", item.speed == null ? null : Number(item.speed).toFixed(2));
        if (autopilotUI) autopilotUI.addEnginePanel(panelBody, item);   // XZX-36 cruise control
        lastTrainFrameId = item.id;                                      // XZX-46: the train a loader popup spots
        if (loadersUI) loadersUI.addTrainPanel(panelBody, item);         // XZX-46 crane spotting (while a session runs)
        if (muUI) muUI.addEnginePanel(panelBody, item);                 // XZX-37 MU sync (2+ locos only)
        if (item.boiler) {
            addRow(panelBody, "Boiler", item.boiler.pressure == null ? null : Number(item.boiler.pressure).toFixed(1));
        }
        suppliesEl = document.createElement("div");
        suppliesEl.className = "supplies";
        panelBody.appendChild(suppliesEl);
        renderSupplies(item, suppliesEl);
        var enabled = canCommand() && features().engines !== false;
        slider(panelBody, "Regulator", 0, 1, 0.05, item.regulator, function (v) {
            sendCommand("engine_control", { id: item.id, control: "regulator", value: v });
        });
        slider(panelBody, "Brake", 0, 1, 0.05, item.brake, function (v) {
            sendCommand("engine_control", { id: item.id, control: "brake", value: v });
        });
        slider(panelBody, "Reverser", -1, 1, 0.05, item.reverser, function (v) {
            sendCommand("engine_control", { id: item.id, control: "reverser", value: v });
        });
        slider(panelBody, "Whistle", 0, 1, 0.05, item.whistle, function (v) {
            sendCommand("engine_control", { id: item.id, control: "whistle", value: v });
        });
        addValveSliders(item, enabled);
        addTrainTonnage(item);
        addUncoupleBox(item);
        addRescueBox(item);
        if (routeUI) routeUI.addTrainButton(panelBody, item);
        if (!enabled) {
            panelBody.querySelectorAll("input").forEach(function (input) { input.disabled = true; });
            var note = document.createElement("p");
            note.className = "note";
            note.textContent = "Controls are off until this process is the host in a loaded world.";
            panelBody.appendChild(note);
        }
        renderConsist();
        renderLists();
        dirty = true;
    }

    // Generator and compressor hand valves (0 closed .. 1 open). Host only; RRWorld calls
    // SetHandvalveGenerator / SetHandvalveCompressor and reads the valve back.
    function addValveSliders(item, enabled) {
        var newBuild = features().valves === true;
        var box = document.createElement("div");
        box.className = "valves";
        panelBody.appendChild(box);
        var result = document.createElement("p");
        result.className = "note small";
        result.hidden = true;
        function one(name, control, value) {
            slider(box, name, 0, 1, 0.05, value, function (v) {
                result.hidden = false;
                result.textContent = name + ": sending " + v + "...";
                sendCommand("engine_control", { id: item.id, control: control, value: v }, {
                    onAck: function (ev) {
                        result.textContent = name + ": " + (ev ? (ev.ok ? "done" : "failed") + (ev.msg ? " (" + ev.msg + ")" : "") : "no answer from the game");
                    }
                });
            });
        }
        var any = false;
        if (item.generator_valve != null) { one("Generator", "generator", item.generator_valve); any = true; }
        if (item.handvalve != null) { one("Compressor", "handvalve", item.handvalve); any = true; }
        var why = "";
        if (!newBuild) why = "Generator and compressor valves need the new RRWorld build. Restart the game to load it.";
        else if (!any) why = "This loco has no generator or compressor valve.";
        if (why) {
            var note = document.createElement("p");
            note.className = "note small";
            note.textContent = why;
            box.appendChild(note);
        }
        if (!newBuild || !enabled) box.querySelectorAll("input").forEach(function (input) { input.disabled = true; });
        box.appendChild(result);
    }

    // ---- Stuck-car rescue (XZX-24) ------------------------------------------------------------
    // "Rescue car..." in car and loco popups. Mode choice, then a confirm step. Host only; RRWorld must be
    // on a build with features.rescue_car, which is only true when config.allow_rescue_car is set.
    var RESCUE_CHOICES = [
        { mode: "rerail_nearest", label: "Put it back on the nearest track", note: "Safest. Moves only this car onto the closest free plain track.", risky: false },
        { mode: "rerail_first", label: "Put it on the first track", note: "Moves the car onto the highest-numbered plain track piece (can be far away).", risky: false },
        { mode: "respawn", label: "Delete and respawn it (risky)", note: "Deletes the car and spawns a copy with the same type, name, number, paint, supplies and freight on the nearest free track. It gets a new id. If the spawn fails, the car is gone until you load a backup.", risky: true }
    ];
    function rescueWhy() {
        if (features().rescue_car !== true) return "Rescue is off. To turn it on: set allow_rescue_car = true in RRWorld\\Scripts\\config.lua and in the game copy (Mods\\RRWorld\\Scripts\\config.lua), back up %LOCALAPPDATA%\\arr\\Saved\\SaveGames, then restart the game.";
        if (!canCommand()) return "Rescue works when this process is the host in a loaded world.";
        return "";
    }
    function rescueLabel(mode) {
        var c = RESCUE_CHOICES.filter(function (r) { return r.mode === mode; })[0];
        return c ? c.label : mode;
    }

    // Pounds from the exported kilogram fields (AFramecar.VehicleTotalMassKg and
    // AFreight.CurrentFreightMass). Empty is total minus cargo when both are known. Fuel and
    // water stay inside the total if the game includes them in VehicleTotalMassKg.
    var TONNAGE_TITLE = "Pounds (1 kg = 2.20462 lb). Total is each car's VehicleTotalMassKg; cargo is CurrentFreightMass; empty is total minus cargo. Fuel and water stay in the total if the game includes them.";
    var LB_PER_KG = 2.20462;
    function fmtLb(kg) {
        var lb = Math.round(kg * LB_PER_KG);
        if (!isFinite(lb)) return "";
        return lb.toLocaleString("en-US") + " lb";
    }
    function cargoMassKnown(f) {
        if (typeof f.freight_mass_kg === "number" && isFinite(f.freight_mass_kg)) return true;
        // No freight component and no cargo listed: treat cargo mass as 0 rather than unknown.
        if (f.freight_mass_kg == null && !f.freight_type && f.freight_amount == null) return true;
        if (f.freight_mass_kg == null && (f.freight_type === "None" || f.freight_type === "" || f.freight_type == null) && (!f.freight_amount || Number(f.freight_amount) === 0)) return true;
        return false;
    }
    function cargoMassKg(f) {
        if (typeof f.freight_mass_kg === "number" && isFinite(f.freight_mass_kg)) return f.freight_mass_kg;
        return 0;
    }
    function summarizeTonnage(cars) {
        var n = cars.length, locos = 0, known = 0, missing = 0, cargoKnown = 0, cargoUnknown = 0;
        var total = 0, cargo = 0;
        cars.forEach(function (f) {
            if (f.loco) locos++;
            if (typeof f.mass_kg === "number" && isFinite(f.mass_kg)) { total += f.mass_kg; known++; }
            else missing++;
            if (cargoMassKnown(f)) { cargo += cargoMassKg(f); cargoKnown++; }
            else cargoUnknown++;
        });
        var who = n === 1 ? "This car" : ("Train: " + n + " cars, " + locos + " loco" + (locos === 1 ? "" : "s"));
        var title = TONNAGE_TITLE;
        var text;
        if (missing === n) text = who + " \u00b7 mass not readable from the game";
        else if (missing) text = who + " \u00b7 " + fmtLb(total) + " from " + known + " of " + n + " cars (mass missing for " + missing + ")";
        else if (cargoUnknown) text = who + " \u00b7 " + fmtLb(total) + " (cargo mass not readable)";
        else text = who + " \u00b7 " + fmtLb(total) + " (" + fmtLb(total - cargo) + " empty, " + fmtLb(cargo) + " cargo)";
        return { text: text, title: title, missing: missing === n };
    }
    // ---- XZX-28: grade, tractive effort, max climbable grade ------------------------------------
    // Grade = rise / run x 100 along the track under the loco. The track piece nearest the loco's x/y is
    // taken from world_tracks.json (start, end, start_tangent, end_tangent) and treated as a cubic Hermite
    // spline. The sign follows the direction the loco faces (its yaw), so + means uphill ahead of the loco.
    // locopitchangle and the actor pitch (exported read-only by RRWorld) are only shown in the tooltip.
    var N_TO_LBF = 0.2248089431;
    var ADHESION_DRY = 0.22;
    var ADHESION_SLIPPERY = 0.15;   // assumption for slippery track; not a game value
    var GRADE_MAX_DIST = 1500;      // cm from the loco to the track; farther = no grade
    var rollResistPct = 0.3;
    try {
        var rrSaved = parseFloat(localStorage.getItem("raillink-rolling-resistance"));
        if (isFinite(rrSaved) && rrSaved >= 0 && rrSaved <= 5) rollResistPct = rrSaved;
    } catch (e) {}

    function num(v) { return typeof v === "number" && isFinite(v) ? v : null; }
    function fmtPct(v, digits) {
        if (v == null || !isFinite(v)) return "";
        var d = digits == null ? 1 : digits;
        var s = (Math.round(v * Math.pow(10, d)) / Math.pow(10, d)).toFixed(d);
        if (parseFloat(s) === 0) s = (0).toFixed(d);
        return (parseFloat(s) > 0 ? "+" : "") + s + "%";
    }
    function fmtLbf(v) {
        if (v == null || !isFinite(v)) return "";
        return Math.round(v).toLocaleString("en-US") + " lbf";
    }
    function hermite(p0, m0, p1, m1, t) {
        var t2 = t * t, t3 = t2 * t;
        return (2 * t3 - 3 * t2 + 1) * p0 + (t3 - 2 * t2 + t) * m0 + (-2 * t3 + 3 * t2) * p1 + (t3 - t2) * m1;
    }
    function hermiteD(p0, m0, p1, m1, t) {
        var t2 = t * t;
        return (6 * t2 - 6 * t) * p0 + (3 * t2 - 4 * t + 1) * m0 + (-6 * t2 + 6 * t) * p1 + (3 * t2 - 2 * t) * m1;
    }
    function pieceGeom(tr) {
        if (!tr || !tr.start || !tr.end) return null;
        var p0 = tr.start, p1 = tr.end;
        if (num(p0.x) == null || num(p1.x) == null) return null;
        // A missing tangent means a straight piece.
        var m0 = tr.start_tangent && num(tr.start_tangent.x) != null ? tr.start_tangent : { x: p1.x - p0.x, y: p1.y - p0.y, z: (p1.z || 0) - (p0.z || 0) };
        var m1 = tr.end_tangent && num(tr.end_tangent.x) != null ? tr.end_tangent : m0;
        return { p0: p0, p1: p1, m0: m0, m1: m1 };
    }
    function splineAt(g, t) {
        return {
            x: hermite(g.p0.x, g.m0.x, g.p1.x, g.m1.x, t),
            y: hermite(g.p0.y, g.m0.y || 0, g.p1.y, g.m1.y || 0, t),
            z: hermite(g.p0.z || 0, g.m0.z || 0, g.p1.z || 0, g.m1.z || 0, t)
        };
    }
    // Closest t on the piece to (x, y), coarse sampling then bisection-free refinement.
    function closestT(g, x, y) {
        var best = 0, bestD = Infinity, n = 40;
        for (var i = 0; i <= n; i++) {
            var t = i / n, p = splineAt(g, t);
            var d = (p.x - x) * (p.x - x) + (p.y - y) * (p.y - y);
            if (d < bestD) { bestD = d; best = t; }
        }
        var step = 1 / n;
        for (var k = 0; k < 12; k++) {
            step /= 2;
            [best - step, best + step].forEach(function (t) {
                if (t < 0 || t > 1) return;
                var p = splineAt(g, t);
                var d = (p.x - x) * (p.x - x) + (p.y - y) * (p.y - y);
                if (d < bestD) { bestD = d; best = t; }
            });
        }
        return { t: best, dist: Math.sqrt(bestD) };
    }
    // Slope (%) of the piece at t along increasing t (start -> end).
    function slopeAt(g, t) {
        var dx = hermiteD(g.p0.x, g.m0.x, g.p1.x, g.m1.x, t);
        var dy = hermiteD(g.p0.y, g.m0.y || 0, g.p1.y, g.m1.y || 0, t);
        var dz = hermiteD(g.p0.z || 0, g.m0.z || 0, g.p1.z || 0, g.m1.z || 0, t);
        var h = Math.sqrt(dx * dx + dy * dy);
        if (!(h > 1e-6)) return null;
        return { pct: 100 * dz / h, dx: dx, dy: dy };
    }
    function gradeForFrame(f) {
        var out = { pct: null, why: "", track: null, dist: null, pitchPct: null, locoPitch: num(f && f.loco_pitch_angle), actorPitch: num(f && f.pitch) };
        if (out.actorPitch != null) out.pitchPct = 100 * Math.tan(out.actorPitch * Math.PI / 180);
        if (!f || num(f.x) == null || num(f.y) == null) { out.why = "loco position unknown"; return out; }
        var list = (tracks && tracks.tracks) || [];
        if (!list.length) { out.why = "no track data"; return out; }
        var best = null;
        for (var i = 0; i < list.length; i++) {
            var g = pieceGeom(list[i]);
            if (!g) continue;
            var c = closestT(g, f.x, f.y);
            if (!best || c.dist < best.dist) best = { dist: c.dist, t: c.t, g: g, tr: list[i] };
        }
        if (!best || best.dist > GRADE_MAX_DIST) { out.why = "no track near the loco"; return out; }
        var s = slopeAt(best.g, best.t);
        if (!s) { out.why = "track slope not readable"; return out; }
        var pct = s.pct;
        if (num(f.yaw) != null) {
            var fx = Math.cos(f.yaw * Math.PI / 180), fy = Math.sin(f.yaw * Math.PI / 180);
            if (fx * s.dx + fy * s.dy < 0) pct = -pct;
            out.facing = true;
        }
        out.pct = pct;
        out.track = best.tr;
        out.dist = best.dist;
        return out;
    }
    function gradeRow(c) {
        // Grade under the lead loco when known, else under the first loco in the consist, else the selected car.
        var f = c.lead || c.cars.filter(function (x) { return x.loco; })[0] || c.me;
        var g = gradeForFrame(f);
        var who = f && f.loco ? "loco" : "car";
        var text = g.pct == null ? "Grade: not available (" + g.why + ")" : "Grade: " + fmtPct(g.pct) + (g.facing ? "" : " (along the track)");
        var tip = ["Grade = rise / run x 100, from the track piece nearest the " + who + " (cubic spline from its start, end and tangents)."];
        tip.push(g.facing ? "+ = uphill in the direction the " + who + " faces." : "Sign is along the track's start -> end.");
        if (g.track) tip.push("Track piece " + g.track.id + " (" + (g.track.type || "?") + "), " + Math.round(g.dist) + " cm away.");
        tip.push("Cross-check, actor pitch: " + (g.pitchPct == null ? "not exported (needs the new RRWorld build)" : fmtPct(g.pitchPct) + " (" + g.actorPitch.toFixed(2) + "\u00b0)"));
        tip.push("Cross-check, locopitchangle: " + (g.locoPitch == null ? "not exported (needs the new RRWorld build)" : g.locoPitch.toFixed(3) + " (units unconfirmed)"));
        return { text: text, title: tip.join("\n"), missing: g.pct == null };
    }

    // Tractive effort and max climbable grade for a consist.
    function summarizeTraction(cars) {
        var locos = cars.filter(function (f) { return f.loco && !f.is_tender; });
        var teMax = 0, teMaxKnown = 0, teMissing = 0, live = 0, liveKnown = 0, driversLbf = 0, driversKnown = 0, slippery = false;
        locos.forEach(function (f) {
            // Rated TE: AFramecar.TractiveEffort (te_spec) is in newtons and matches the game's published
            // lbf figures (shay 26,231 N = 5,897 lbf, Porter 12,767 N = 2,870 lbf, mosca 38,308 N = 8,612 lbf).
            // tractiveeffort_lbf (te_lbf) is exported as 0 in the live game, so it is only a fallback.
            var spec = num(f.te_spec);
            var te = spec != null && spec > 0 ? spec * N_TO_LBF : null;
            if (te == null) { var raw = num(f.te_lbf); if (raw != null && raw > 0) te = raw; }
            if (te != null) { teMax += te; teMaxKnown++; } else teMissing++;
            var lv = num(f.te_current);
            if (lv != null) { live += lv; liveKnown++; }
            var d = num(f.drivers_force_n);
            if (d != null && d > 0) { driversLbf += d * N_TO_LBF; driversKnown++; }
        });
        cars.forEach(function (f) { if (f.slippery === true) slippery = true; });
        var weightLb = 0, weightMissing = 0;
        cars.forEach(function (f) {
            var m = num(f.mass_kg);
            if (m != null) weightLb += m * LB_PER_KG; else weightMissing++;
        });
        var r = { locos: locos.length, teMax: teMax, teMaxKnown: teMaxKnown, teMissing: teMissing, live: live, liveKnown: liveKnown,
            driversLbf: driversLbf, driversKnown: driversKnown, slippery: slippery, weightLb: weightLb, weightMissing: weightMissing };
        if (locos.length && teMaxKnown && weightLb > 0) {
            r.teGrade = (teMax - (rollResistPct / 100) * weightLb) / weightLb * 100;
            if (driversKnown === locos.length) {
                var mu = slippery ? ADHESION_SLIPPERY : ADHESION_DRY;
                r.adhGrade = (mu * driversLbf - (rollResistPct / 100) * weightLb) / weightLb * 100;
                r.mu = mu;
            }
            r.maxGrade = r.adhGrade != null ? Math.min(r.teGrade, r.adhGrade) : r.teGrade;
            r.limitedBy = r.adhGrade != null && r.adhGrade < r.teGrade ? "adhesion" : "tractive effort";
        }
        return r;
    }
    function teRow(r) {
        if (!r.locos) return null;
        var text, missing = false;
        if (!r.teMaxKnown) { text = "TE: missing (needs the new RRWorld build)"; missing = true; }
        else {
            text = "TE: " + fmtLbf(r.teMax) + " max";
            if (r.liveKnown) text += " (live " + Math.round(r.live).toLocaleString("en-US") + ", units unconfirmed)";
            if (r.teMissing) text += " \u00b7 TE missing for " + r.teMissing + " of " + r.locos + " locos";
        }
        var tip = ["Max TE = sum of the rated tractive effort of the locos in this train (tenders not counted): TractiveEffort (exported as te_spec, in newtons) x 0.2248 = lbf. Falls back to tractiveeffort_lbf if te_spec is missing.",
            "Live = sum of currenttractiveeffort; its units are unconfirmed, so it is shown as exported."];
        return { text: text, title: tip.join("\n"), missing: missing };
    }
    function maxGradeRow(r) {
        if (!r.locos) return null;
        var text, missing = false;
        if (!r.teMaxKnown) { text = "Max grade: TE missing"; missing = true; }
        else if (!(r.weightLb > 0)) { text = "Max grade: train weight not readable"; missing = true; }
        else {
            text = "Max grade \u2248 " + fmtPct(Math.max(0, r.maxGrade)).replace(/^\+/, "") + " (limited by " + r.limitedBy + ")";
            if (r.teMissing) text += " \u00b7 partial: TE missing for " + r.teMissing + " loco" + (r.teMissing === 1 ? "" : "s");
            if (r.weightMissing) text += " \u00b7 weight missing for " + r.weightMissing + " car" + (r.weightMissing === 1 ? "" : "s");
        }
        var tip = ["Max grade % \u2248 (sum of loco TE - rolling resistance) / train weight x 100.",
            "TE: " + (r.teMaxKnown ? fmtLbf(r.teMax) : "missing") + " \u00b7 train weight (incl. tenders and cargo): " + Math.round(r.weightLb).toLocaleString("en-US") + " lb",
            "Rolling resistance: " + rollResistPct + "% of the train weight (Settings)."];
        if (r.teGrade != null) tip.push("TE-limited: " + fmtPct(r.teGrade));
        if (r.adhGrade != null) tip.push("Adhesion-limited: " + fmtPct(r.adhGrade) + " (adhesion " + r.mu + (r.slippery ? ", slippery track" : "") + " x " + Math.round(r.driversLbf).toLocaleString("en-US") + " lbf on the drivers)");
        else if (r.teMaxKnown) tip.push("Adhesion-limited: driver weight not exported (needs the new RRWorld build).");
        tip.push("Curves and the physics difficulty setting are not included; treat it as an estimate.");
        return { text: text, title: tip.join("\n"), missing: missing };
    }

    // ---- XZX-28: train ordering, lead loco = the loco a player was most recently in -----------------
    // Last loco per player: players[].loco_id (ASCharacter.PossessedLocomotive) or a loco whose
    // current_player (AFramecar.CurrentPlayer) is the player's name. Remembered in localStorage so it
    // survives leaving the loco and reloading the page. Several players: the most recent observation wins.
    var LAST_LOCO_KEY = "raillink-last-loco";
    var lastLocoByPlayer = {};
    try { lastLocoByPlayer = JSON.parse(localStorage.getItem(LAST_LOCO_KEY) || "{}") || {}; } catch (e) { lastLocoByPlayer = {}; }
    var lastLocoSeq = 0;
    Object.keys(lastLocoByPlayer).forEach(function (k) { lastLocoSeq = Math.max(lastLocoSeq, lastLocoByPlayer[k].seq || 0); });

    function saveLastLoco() {
        try { localStorage.setItem(LAST_LOCO_KEY, JSON.stringify(lastLocoByPlayer)); } catch (e) {}
    }
    function noteOccupied(playerKey, playerName, locoId) {
        var cur = lastLocoByPlayer[playerKey];
        if (cur && cur.locoId === locoId && cur.present) { cur.name = playerName || cur.name; return; }
        lastLocoSeq++;
        lastLocoByPlayer[playerKey] = { locoId: locoId, name: playerName || playerKey, seq: lastLocoSeq, present: true };
    }
    function updateLastLoco(w) {
        if (!w) return;
        var frames = w.frames || [];
        var locoById = {};
        frames.forEach(function (f) { if (f.loco) locoById[f.id] = f; });
        var seenNow = {};
        function occupy(key, name, locoId) {
            if (seenNow[key]) return;
            seenNow[key] = true;
            noteOccupied(key, name, locoId);
        }
        (w.players || []).forEach(function (p) {
            var key = p.name ? "name:" + p.name : "id:" + p.id;
            var locoId = null;
            if (p.loco_id && locoById[p.loco_id]) locoId = p.loco_id;
            if (!locoId && p.name) {
                for (var i = 0; i < frames.length; i++) {
                    if (frames[i].loco && frames[i].current_player && frames[i].current_player === p.name) { locoId = frames[i].id; break; }
                }
            }
            if (locoId) occupy(key, p.name, locoId);
        });
        // Locos that name a player even if that player is not in the players list.
        frames.forEach(function (f) {
            if (f.loco && f.current_player) occupy("name:" + f.current_player, f.current_player, f.id);
        });
        var changed = Object.keys(seenNow).length > 0;
        Object.keys(lastLocoByPlayer).forEach(function (k) {
            var e = lastLocoByPlayer[k];
            if (e.present && !seenNow[k]) { e.present = false; changed = true; }
        });
        if (changed) saveLastLoco();
    }
    // Most recent remembered loco that is in this consist. Returns { loco, player } or null.
    function lastOccupiedLoco(cars) {
        var ids = {};
        cars.forEach(function (f) { if (f.loco) ids[f.id] = f; });
        var best = null;
        Object.keys(lastLocoByPlayer).forEach(function (k) {
            var e = lastLocoByPlayer[k];
            if (!e || !ids[e.locoId]) return;
            // A player still in the loco beats one who has left; then the most recent.
            var better = !best || (e.present && !best.present) || (!!e.present === !!best.present && e.seq > best.seq);
            if (better) best = { seq: e.seq, present: !!e.present, loco: ids[e.locoId], player: e.name || k.replace(/^name:/, "") };
        });
        return best;
    }
    // XZX-32: longest chain walked from one car (was 120, which clipped long trains).
    var CONSIST_WALK_CAP = 400;
    function otherEnd(car, fromId) {
        if (car.coupled_front === fromId) return car.coupled_rear;
        if (car.coupled_rear === fromId) return car.coupled_front;
        return null;
    }
    // Walk from `start` through link `firstId` without going back.
    function walkFrom(start, firstId, byId) {
        var out = [], prev = start.id, id = firstId, seen = {};
        seen[start.id] = true;
        while (id && byId[id] && !seen[id] && out.length < CONSIST_WALK_CAP) {
            var cur = byId[id];
            seen[cur.id] = true;
            out.push(cur);
            var next = otherEnd(cur, prev);
            prev = cur.id;
            id = next;
        }
        return out;
    }
    function isLocoEnd(f) { return !!(f && f.loco && !f.is_tender); }
    // Angle between the car's facing (yaw) and the direction to a neighbour, degrees 0..180.
    function facingAngle(car, neighbour) {
        if (!car || !neighbour || num(car.yaw) == null) return null;
        var dx = neighbour.x - car.x, dy = neighbour.y - car.y;
        if (!isFinite(dx) || !isFinite(dy) || (dx === 0 && dy === 0)) return null;
        var a = Math.atan2(dy, dx) * 180 / Math.PI - car.yaw;
        a = ((a % 360) + 360) % 360;
        return a > 180 ? 360 - a : a;
    }
    // Does the car's front point outward (away from the train)? Uses the neighbour on its rear side, or the front side.
    function frontPointsOutward(endCar, inwardNeighbour) {
        var ang = facingAngle(endCar, inwardNeighbour);
        if (ang == null) return null;
        // neighbour is inward; outward means facing away from it: angle > 90
        return ang > 90;
    }
    // Order the consist front-to-back. c = consistOf(...) result before ordering.
    function orderConsist(c, byId) {
        var cars = c.cars;
        var res = { cars: cars, frontEnd: c.frontEnd, rearEnd: c.rearEnd, lead: null, leadPlayer: null, reason: "unchanged" };
        if (cars.length < 2) return res;
        function orientFromLead(lead) {
            // Beyond the lead's front coupler -> left/front; lead; beyond its rear coupler.
            var frontChain = lead.coupled_front ? walkFrom(lead, lead.coupled_front, byId) : [];
            var rearChain = lead.coupled_rear ? walkFrom(lead, lead.coupled_rear, byId) : [];
            return frontChain.slice().reverse().concat([lead]).concat(rearChain);
        }
        function flip(r) {
            r.cars = r.cars.slice().reverse();
            var t = r.frontEnd; r.frontEnd = r.rearEnd; r.rearEnd = t;
        }
        var occ = lastOccupiedLoco(cars);
        if (occ) {
            res.cars = orientFromLead(occ.loco);
            res.lead = occ.loco;
            res.leadPlayer = occ.player;
            res.reason = "last occupied";
            return res;
        }
        var locos = cars.filter(isLocoEnd);
        if (!locos.length) { res.reason = "no loco"; return res; }
        var left = cars[0], right = cars[cars.length - 1];
        var lL = isLocoEnd(left), rL = isLocoEnd(right);
        if (lL && !rL) { res.lead = left; res.reason = "engine end"; return res; }
        if (!lL && rL) { flip(res); res.lead = right; res.reason = "engine end"; return res; }
        if (lL && rL) {
            // Both ends have a loco: the lead is the end loco whose front points outward. If both or neither do,
            // use reverser / speed sign; otherwise keep the current order.
            var leftOut = frontPointsOutward(left, cars[1]);
            var rightOut = frontPointsOutward(right, cars[cars.length - 2]);
            var pick = null;
            if (leftOut === true && rightOut !== true) pick = "left";
            else if (rightOut === true && leftOut !== true) pick = "right";
            if (!pick) {
                var score = function (f) {
                    var s = 0;
                    if (num(f.reverser) != null && f.reverser !== 0) s += f.reverser > 0 ? 1 : -1;
                    return s;
                };
                var sl = score(left), sr = score(right);
                if (sl > sr) pick = "left"; else if (sr > sl) pick = "right";
            }
            if (pick === "right") { flip(res); res.lead = right; }
            else res.lead = left;
            res.reason = "both ends have a loco";
            return res;
        }
        // Loco only in the middle: the end nearer to a loco goes left.
        var firstIdx = -1, lastIdx = -1;
        cars.forEach(function (f, i) { if (isLocoEnd(f)) { if (firstIdx < 0) firstIdx = i; lastIdx = i; } });
        var distLeft = firstIdx, distRight = cars.length - 1 - lastIdx;
        if (distRight < distLeft) { flip(res); res.lead = locos[locos.length - 1]; }
        else res.lead = locos[0];
        res.reason = "loco in the middle";
        return res;
    }
    function orderNote(c) {
        if (c.reason === "last occupied") return "front of the train (lead loco's front) is on the left";
        if (c.reason === "engine end" || c.reason === "both ends have a loco" || c.reason === "loco in the middle") return "engine end is on the left";
        return "front of the selected car is on the left";
    }
    function leadText(o) {
        if (!o.lead) return "";
        var name = frameTitle(o.lead);
        if (o.reason === "last occupied") return "lead: " + name + " (last driven by " + (o.leadPlayer || "a player") + ")";
        return "lead: " + name;
    }

    function uncoupleWhy() {
        if (!canCommand()) {
            return world && world.host === false
                ? "Uncouple works when this process is the host in a loaded world."
                : "Uncouple needs a live host world.";
        }
        if (features().uncouple !== true) {
            return "Uncouple is off. To turn it on: set allow_uncouple = true in RRWorld\\Scripts\\config.lua and in the game copy, then restart the game.";
        }
        return "";
    }
    function paintUncouple(item) {
        if (!uncoupleUi || uncoupleUi.id !== item.id) return;
        var why = uncoupleWhy();
        ["front", "rear"].forEach(function (end) {
            var btn = uncoupleUi[end];
            if (!btn) return;
            var linked = end === "front" ? item.coupled_front : item.coupled_rear;
            btn.disabled = !!why || !linked || uncoupleUi.busy;
            btn.title = why || (!linked ? "That end is already uncoupled." : "Opens the " + end + " coupler (host only).");
        });
        if (uncoupleUi.why) {
            uncoupleUi.why.textContent = why;
            uncoupleUi.why.hidden = !why;
        }
    }
    function physicsRows(c) {
        var rows = [];
        rows.push(gradeRow(c));
        var r = summarizeTraction(c.cars);
        var te = teRow(r);
        if (te) rows.push(te);
        var mg = maxGradeRow(r);
        if (mg) rows.push(mg);
        var lt = leadText(c);
        if (lt) rows.push({ text: lt, title: c.reason === "last occupied" ? "The lead loco is the loco in this train that a player was most recently in. Front to back follows that loco's own front coupler." : "No player has been seen in a loco of this train, so the engine end is used.", missing: false, lead: true });
        return rows;
    }
    function fillPhysics(el, c) {
        if (!el) return;
        el.textContent = "";
        physicsRows(c).forEach(function (row) {
            var d = document.createElement("div");
            d.className = "physics-row" + (row.missing ? " missing" : "") + (row.lead ? " lead" : "");
            d.textContent = row.text;
            d.title = row.title;
            el.appendChild(d);
        });
    }
    function paintTonnage(item) {
        if (!tonnageEl) return;
        var c = consistOf(item);
        var t = summarizeTonnage(c.cars);
        fillPhysics(physicsEl, c);
        tonnageEl.textContent = t.text;
        tonnageEl.title = t.title;
        tonnageEl.className = "train-tonnage" + (t.missing ? " missing" : "");
    }
    function addTrainTonnage(item) {
        var el = document.createElement("p");
        el.className = "train-tonnage";
        panelBody.appendChild(el);
        tonnageEl = el;
        var box = document.createElement("div");
        box.className = "train-physics";
        panelBody.appendChild(box);
        physicsEl = box;
        paintTonnage(item);
    }
    function addUncoupleBox(item) {
        var box = document.createElement("div");
        box.className = "uncouple";
        panelBody.appendChild(box);
        var row = document.createElement("div");
        row.className = "uncouple-row";
        box.appendChild(row);
        var why = uncoupleWhy();
        var result = document.createElement("p");
        result.className = "note small uncouple-result";
        var note = document.createElement("p");
        note.className = "note small uncouple-why";
        uncoupleUi = { id: item.id, result: result, why: note, busy: false };
        ["front", "rear"].forEach(function (end) {
            var btn = document.createElement("button");
            btn.type = "button";
            btn.className = "uncouple-" + end;
            btn.textContent = end === "front" ? "Uncouple front" : "Uncouple rear";
            uncoupleUi[end] = btn;
            btn.addEventListener("click", function () {
                var ui = uncoupleUi;
                if (!ui || ui.busy || btn.disabled) return;
                ui.busy = true;
                result.hidden = false;
                result.textContent = "Sending uncouple_car (" + end + ")\u2026";
                result.className = "note small uncouple-result";
                paintUncouple(frameById(item.id) || item);
                sendCommand("uncouple_car", { id: item.id, end: end }, {
                    timeoutMs: 8000,
                    onAck: function (ev) {
                        ui.busy = false;
                        result.textContent = ev ? ((ev.ok ? "Done: " : "Failed: ") + (ev.msg || "")) : "No answer from the game yet. Check the game is running and you are the host.";
                        result.className = "note small uncouple-result " + (ev && ev.ok ? "ok" : "bad");
                        consistUncoupleMsg = result.textContent;
                        paintUncouple(frameById(item.id) || item);
                    }
                });
            });
            row.appendChild(btn);
        });
        box.appendChild(result);
        box.appendChild(note);
        paintUncouple(item);
    }

    function addRescueBox(item) {
        var box = document.createElement("div");
        box.className = "rescue";
        panelBody.appendChild(box);
        var why = rescueWhy();
        var open = document.createElement("button");
        open.type = "button";
        open.className = "rescue-open";
        open.textContent = "Rescue car\u2026";
        open.disabled = !!why;
        open.title = why || "Uncouple this car, then put it back on the track or respawn it (host only).";
        box.appendChild(open);
        if (why) {
            var off = document.createElement("p");
            off.className = "note small rescue-off";
            off.textContent = why;
            box.appendChild(off);
            return;
        }
        var form = document.createElement("div");
        form.className = "rescue-form";
        form.hidden = true;
        box.appendChild(form);
        var result = document.createElement("p");
        result.className = "note small rescue-result";
        result.hidden = true;
        box.appendChild(result);
        var chosen = "rerail_nearest";
        function renderChoose() {
            form.textContent = "";
            var warn = document.createElement("p");
            warn.className = "note small rescue-warn";
            warn.textContent = "Back up %LOCALAPPDATA%\\arr\\Saved\\SaveGames first. Both couplers are opened before anything moves. Try it on a spare car first.";
            form.appendChild(warn);
            RESCUE_CHOICES.forEach(function (c) {
                var lab = document.createElement("label");
                lab.className = "rescue-choice" + (c.risky ? " risky" : "");
                var r = document.createElement("input");
                r.type = "radio";
                r.name = "rescue-mode";
                r.value = c.mode;
                r.checked = c.mode === chosen;
                r.addEventListener("change", function () { if (r.checked) chosen = c.mode; });
                var t = document.createElement("span");
                var strong = document.createElement("strong");
                strong.textContent = c.label;
                var small = document.createElement("small");
                small.textContent = c.note;
                t.appendChild(strong);
                t.appendChild(small);
                lab.appendChild(r);
                lab.appendChild(t);
                form.appendChild(lab);
            });
            var saveLab = document.createElement("label");
            saveLab.className = "rescue-save";
            var saveBox = document.createElement("input");
            saveBox.type = "checkbox";
            saveBox.className = "rescue-save-box";
            var saveTxt = document.createElement("span");
            saveTxt.textContent = "Save the game to slot RRLink1 first (the game's normal save, not an autosave; the rescue stops if the save fails)";
            saveLab.appendChild(saveBox);
            saveLab.appendChild(saveTxt);
            form.appendChild(saveLab);
            var row = document.createElement("div");
            row.className = "actions";
            var next = document.createElement("button");
            next.type = "button";
            next.textContent = "Continue";
            next.className = "rescue-next";
            var cancel = document.createElement("button");
            cancel.type = "button";
            cancel.textContent = "Cancel";
            cancel.addEventListener("click", function () { form.hidden = true; open.disabled = false; });
            next.addEventListener("click", function () { renderConfirm(saveBox.checked); });
            row.appendChild(next);
            row.appendChild(cancel);
            form.appendChild(row);
        }
        function renderConfirm(saveFirst) {
            form.textContent = "";
            var c = RESCUE_CHOICES.filter(function (r) { return r.mode === chosen; })[0];
            var q = document.createElement("p");
            q.className = "rescue-question" + (c.risky ? " risky" : "");
            q.textContent = (c.risky ? "Delete and respawn " : "Rescue ") + frameTitle(item) + "? " + c.note +
                (saveFirst ? " The game saves to RRLink1 first." : " No save is made first.") + " This cannot be undone from the map.";
            form.appendChild(q);
            var row = document.createElement("div");
            row.className = "actions";
            var yes = document.createElement("button");
            yes.type = "button";
            yes.className = "rescue-confirm" + (c.risky ? " danger" : "");
            yes.textContent = c.risky ? "Yes, delete and respawn" : "Yes, rescue it";
            var back = document.createElement("button");
            back.type = "button";
            back.textContent = "Back";
            back.addEventListener("click", renderChoose);
            yes.addEventListener("click", function () {
                yes.disabled = true;
                back.disabled = true;
                result.hidden = false;
                result.textContent = "Sending rescue_car (" + rescueLabel(chosen) + ")\u2026";
                sendCommand("rescue_car", { id: item.id, mode: chosen, save_first: !!saveFirst }, {
                    timeoutMs: 15000,
                    onAck: function (ev) {
                        form.hidden = true;
                        open.disabled = false;
                        if (!ev) { result.textContent = "No answer from the game within 15 s. Check events and RRWorld.log before trying again."; return; }
                        result.textContent = (ev.ok ? "Done: " : "Failed: ") + (ev.msg || "");
                        result.className = "note small rescue-result " + (ev.ok ? "ok" : "bad");
                    }
                });
            });
            row.appendChild(yes);
            row.appendChild(back);
            form.appendChild(row);
        }
        open.addEventListener("click", function () {
            open.disabled = true;
            form.hidden = false;
            renderChoose();
        });
    }

    function openCar(item) {
        selection = item;
        showPanel(frameName(item, prettyType(item) || "Car"));
        addNameRow(item, openCar);
        addFollowButton(panelBody, "frame", item);
        lastTrainFrameId = item.id;                                      // XZX-46
        if (loadersUI) loadersUI.addTrainPanel(panelBody, item);
        brakeRowEl = addRow(panelBody, "Brake", Math.round(brakeFrac(item) * 100) + "%");
        addRow(panelBody, "Number", item.number);
        addRow(panelBody, "Type", labelOf(item.type || item.class));
        addRow(panelBody, "Speed", item.speed == null ? null : Number(item.speed).toFixed(2));
        if (item.freight_type || item.freight_amount != null) addCargoRow(panelBody, "Freight", item.freight_type, item.freight_amount, item.freight_max, loadWord(item));
        if (item.is_tender || item.tender || /tender/i.test(String(item.type || ""))) {
            suppliesEl = document.createElement("div");
            suppliesEl.className = "supplies";
            panelBody.appendChild(suppliesEl);
            renderSupplies(item, suppliesEl);
        }
        addBrakeToggle(item);
        addTrainTonnage(item);
        addUncoupleBox(item);
        addRescueBox(item);
        if (routeUI) routeUI.addTrainButton(panelBody, item);
        renderConsist();
        renderLists();
        dirty = true;
    }

    // One On/Off button for a car's brake. Off sends 0, On sends 1 (100%). The label follows the snapshot
    // (50% or more counts as On), so it changes when the next world.json arrives, not when you click.
    function brakeIsOn(item) {
        return brakeFrac(item) >= 0.5;
    }

    function brakeToggleWhy() {
        if (features().car_brake !== true) return "Restart the game onto the new RRWorld build to use car brakes.";
        if (!canCommand()) return "Car brakes work when this process is the host in a loaded world.";
        return "";
    }

    function paintBrakeToggle(item) {
        if (!brakeUi || brakeUi.id !== item.id) return;
        var on = brakeIsOn(item);
        var why = brakeToggleWhy();
        brakeUi.btn.textContent = brakeUi.busy ? "Sending..." : (on ? "Brake: On (click to release)" : "Brake: Off (click to apply)");
        brakeUi.btn.setAttribute("aria-pressed", on ? "true" : "false");
        brakeUi.btn.disabled = !!why || brakeUi.busy;
        brakeUi.btn.title = why || (on ? "Sends set_car_brake 0 (host only)." : "Sends set_car_brake 1 = 100% (host only).");
        if (brakeUi.train) brakeUi.train.disabled = !!why || brakeUi.busy;
        brakeUi.why.textContent = why;
        brakeUi.why.hidden = !why;
    }

    function addBrakeToggle(item) {
        var wrap = document.createElement("div");
        wrap.className = "brake-ctl";
        var btn = document.createElement("button");
        btn.type = "button";
        wrap.appendChild(btn);
        var train = null;
        if (item.coupled_front || item.coupled_rear) {
            train = document.createElement("button");
            train.type = "button";
            train.textContent = "Release brakes on this train";
            train.title = "Sends set_car_brake 0 for every coupled car (host only).";
            wrap.appendChild(train);
        }
        var result = document.createElement("p");
        result.className = "note small";
        var why = document.createElement("p");
        why.className = "note small";
        panelBody.appendChild(wrap);
        panelBody.appendChild(result);
        panelBody.appendChild(why);
        brakeUi = { id: item.id, btn: btn, train: train, result: result, why: why, busy: false };
        function fire(value, scope) {
            var ui = brakeUi;
            if (!ui || ui.busy) return;
            ui.busy = true;
            ui.result.textContent = "";
            paintBrakeToggle(frameById(item.id) || item);
            var args = { id: item.id, value: value };
            if (scope) args.scope = scope;
            sendCommand("set_car_brake", args, {
                timeoutMs: 5000,
                onAck: function (ev) {
                    ui.busy = false;
                    ui.result.textContent = ev ? ((ev.ok ? "Done: " : "Failed: ") + (ev.msg || "")) : "No answer from the game yet. Check the game is running and you are the host.";
                    paintBrakeToggle(frameById(item.id) || item);
                },
            }).then(function (reply) {
                if (reply === null && ui.busy) { ui.busy = false; paintBrakeToggle(frameById(item.id) || item); }
            }).catch(function () {
                ui.busy = false;
                ui.result.textContent = "Not sent: map server not answering.";
                paintBrakeToggle(frameById(item.id) || item);
            });
        }
        btn.addEventListener("click", function () {
            var cur = frameById(item.id) || item;
            fire(brakeIsOn(cur) ? 0 : 1, null);
        });
        if (train) train.addEventListener("click", function () { fire(0, "train"); });
        paintBrakeToggle(item);
    }

    function openInfo(title, item, extra, noNote) {
        selection = item;
        showPanel(title);
        addRow(panelBody, "Name", labelOf(item.name));
        addRow(panelBody, "Class", labelOf(item.class || item.type || item.kind));
        if (extra) extra();
        if (!noNote) {
            var note = document.createElement("p");
            note.className = "note";
            note.textContent = "Shown on the map only. Crane and chute controls are not available.";
            panelBody.appendChild(note);
        }
        renderConsist();
        renderLists();
        dirty = true;
    }

    // One storage line: "Input 1   [icon] Logs 5 / 20". Read-only.
    function addStoreRow(parent, label, store, owner) {
        var cargo = storageCargo(store, owner);
        var row = document.createElement("div");
        row.className = "row cargo";
        var a = document.createElement("span");
        a.textContent = label;
        var b = document.createElement("span");
        var first = cargo.split("/")[0];
        if (first) b.appendChild(cargoIconEl(first));
        var txt = (cargo ? cargoText(cargo) : "Cargo not reported") + " " + fmtAmt(store.amount);
        if (store.unlimited) txt += " / unlimited";
        else if (store.max != null && isFinite(Number(store.max)) && Number(store.max) > 0) txt += " / " + fmtAmt(store.max);
        b.appendChild(document.createTextNode(txt));
        row.appendChild(a);
        row.appendChild(b);
        parent.appendChild(row);
        return row;
    }

    function addStoreRows(item, stores) {
        var counts = { educt: 0, product: 0 };
        var totals = { educt: 0, product: 0 };
        stores.forEach(function (s) { if (s.role === "educt" || s.role === "product") totals[s.role]++; });
        stores.forEach(function (store) {
            var role = store.role === "educt" ? "educt" : (store.role === "product" ? "product" : null);
            var label = "Stored";
            if (role) {
                counts[role]++;
                label = (role === "educt" ? "Input" : "Output") + (totals[role] > 1 ? " " + counts[role] : "");
            }
            addStoreRow(panelBody, label, store, item);
        });
    }

    // XZX-46/49: a crane or chute (loader layer): cargo, stock, the track beside it, and "Spot <cargo>" for a train
    var lastTrainFrameId = null;
    function openLoader(item) {
        selection = item;
        item.kind = item.kind === "unload" || item.kind === "unloader" ? "unload" : "loader";   // XZX-64
        showPanel(item.label || (item.kind === "unloader" || item.kind === "unload" ? "Unload point" : "Loader"));
        if (loadersUI) loadersUI.addLoaderPanel(panelBody, item, addRow);
        renderConsist();
        renderLists();
        dirty = true;
    }
    // The train a loader popup offers to spot: the followed train, else the last train opened, else the nearest
    // locomotive within 200 m of the crane's track.
    function trainForLoader(loader, foot) {
        if (follow && followTarget && followTarget.kind === "frame" && frameById(followTarget.id)) return { frameId: followTarget.id, why: "followed" };
        if (lastTrainFrameId != null && frameById(lastTrainFrameId)) return { frameId: lastTrainFrameId, why: "selected" };
        var best = null, bd = 20000, p = foot || loader;
        ((world && world.frames) || []).forEach(function (f) {
            if (!f.loco || f.x == null) return;
            var d = Math.hypot(Number(f.x) - p.x, Number(f.y) - p.y);
            if (d < bd) { bd = d; best = f; }
        });
        return best ? { frameId: best.id, why: "nearest train" } : null;
    }

    function openIndustry(item) {
        var fuel = FUEL_KEYS[markerKey(item)];
        openInfo(labelOf(item.name) || "Industry", item, function () {
            if (!(item.storages || []).length) addRow(panelBody, "Storage", "none");
            addStoreRows(item, item.storages || []);
            if (item.cranes && item.cranes.length) addRow(panelBody, "Cranes", item.cranes.length);
        }, fuel);
    }

    // Water towers, sand houses and other stops that the export lists as facilities. Amounts come from the
    // facility's own stores, else from the industry with the same id.
    function openFacility(item) {
        var w = shownWorld();
        var twin = ((w && w.industries) || []).filter(function (i) { return i.id === item.id; })[0];
        var fk = labelOf(item.facility_kind || (item.kind !== "facility" ? item.kind : ""));
        var title = labelOf(item.name) || (fk ? fk.charAt(0).toUpperCase() + fk.slice(1) + " stop" : "Facility");
        openInfo(title, item, function () {
            var stores = (item.stores || []).map(function (s) { return Object.assign({ role: "product" }, s); });
            if (!stores.length && twin) stores = (twin.storages || []).filter(function (s) { return s.role === "product"; });
            if (stores.length) addStoreRows(twin || item, stores.map(function (s) { return Object.assign({}, s, { role: null }); }));
            else addRow(panelBody, "Stored", "not reported (needs the new RRWorld build)");
        }, true);
    }

    // ---- Lists, Locate, Follow, coupling bar (XZX-22 items 1-3) -------------------------------
    // Frame groups for the lists: locos, tenders, cabooses and other cars without freight, freight cars.
    function frameText(f) {
        return (String(f.type || "") + " " + String(f["class"] || "")).toLowerCase();
    }
    function frameGroup(f) {
        if (f.loco) return "loco";
        var t = frameText(f);
        if (f.is_tender || /tender/.test(t)) return "tender";
        if (/caboose|waycar|coach|dsprr|dspp|plow|handcar/.test(t)) return "misc";
        var hasFreightField = Object.prototype.hasOwnProperty.call(f, "freight_amount");
        if (hasFreightField && f.freight_amount == null && f.freight_type == null) return "misc";
        return "freight";
    }
    function frameKind(f) { return f.loco ? "engine" : "car"; }
    // "plantationcar_flatcar_stakes" -> "Plantation flatcar stakes"; short form drops the plantation/flatcar prefix.
    function prettyType(f, short) {
        var t = labelOf(f && f.type) || labelOf(f && f["class"]).replace(/_C$/, "");
        if (short) t = t.replace(/^plantationcar_/i, "").replace(/^flatcar_/i, "");
        else t = t.replace(/^plantationcar_/i, "Plantation ");
        t = t.replace(/_/g, " ").replace(/ +/g, " ").trim();
        return t ? t.charAt(0).toUpperCase() + t.slice(1) : "";
    }
    function frameTitle(f) {
        var n = labelOf(f.number);
        var base = frameName(f, prettyType(f) || (f.loco ? "Locomotive" : "Car"));
        return n && base.indexOf(n) < 0 ? base + " #" + n : base;
    }
    function playerById(id) {
        var w = shownWorld();
        var list = (w && w.players) || [];
        for (var i = 0; i < list.length; i++) if (list[i].id === id) return list[i];
        return null;
    }

    // Locate: centre on the item, zoom in to at least 12.5, flash a ring for a few seconds, open its popup.
    var flash = null;   // { id, until }
    var flashTimer = null;
    function flashTick() {
        flashTimer = null;
        dirty = true;
        draw();
        if (flash && Date.now() < flash.until) flashTimer = setTimeout(flashTick, 90);
        else { flash = null; dirty = true; draw(); }
    }
    function locate(kind, item, openIt) {
        if (!item || item.x == null || item.y == null) {
            setHint("No position for that item in the snapshot.");
            return;
        }
        if (follow && !(followTarget && followTarget.id && followTarget.id === item.id)) setFollow(null);
        view.cx = Number(item.x);
        view.cy = Number(item.y);
        view.zoom = Math.min(14, Math.max(view.zoom, 12.5));
        flash = { id: item.id, until: Date.now() + 3200 };
        if (!flashTimer) flashTimer = setTimeout(flashTick, 90);
        if (openIt !== false) openHit({ kind: kind, item: item });
        dirty = true;
        draw();
    }
    function drawFlash() {
        if (!flash) return;
        var w = shownWorld();
        if (!w) return;
        var item = frameById(flash.id) || playerById(flash.id);
        if (!item) {
            [w.industries, w.facilities].forEach(function (list) {
                (list || []).forEach(function (it) { if (!item && it.id === flash.id) item = it; });
            });
        }
        if (!item || item.x == null) return;
        var p = worldToScreen(item.x, item.y);
        var left = Math.max(0, flash.until - Date.now());
        var phase = (Date.now() % 900) / 900;
        ctx.save();
        ctx.beginPath();
        ctx.arc(p.sx, p.sy, 14 + 22 * phase, 0, Math.PI * 2);
        ctx.strokeStyle = "rgba(255, 236, 120," + (Math.min(1, left / 800) * (1 - phase)).toFixed(3) + ")";
        ctx.lineWidth = 3;
        ctx.stroke();
        ctx.beginPath();
        ctx.arc(p.sx, p.sy, 13, 0, Math.PI * 2);
        ctx.strokeStyle = "#ffec78";
        ctx.lineWidth = 2;
        ctx.stroke();
        ctx.restore();
    }

    // Follow: any player or frame. followTarget { kind: "player" | "frame", id } ; id null = the first player.
    var followTarget = { kind: "player", id: null };
    function followItem() {
        var w = shownWorld();
        if (!w || !followTarget) return null;
        if (followTarget.kind === "frame") return frameById(followTarget.id);
        var players = w.players || [];
        if (followTarget.id == null) return players[0] || null;
        return playerById(followTarget.id);
    }
    function followName() {
        if (!followTarget) return "";
        var it = followItem();
        if (followTarget.kind === "frame") return it ? frameTitle(it) : "a car that left the snapshot";
        if (followTarget.id == null) return "";
        return it ? (labelOf(it.name) || "player") : "a player who left";
    }
    function paintFollow() {
        var named = follow && followTarget && (followTarget.kind === "frame" || followTarget.id != null);
        followBtn.textContent = named ? "Following " + followName() + " \u2715" : "Follow";
        followBtn.title = follow ? "Click (or press Esc) to stop following" : "Follow the first player";
        followBtn.setAttribute("aria-pressed", follow ? "true" : "false");
        followBtn.className = named ? "following" : "";
        if (followUi) followUi();
    }
    var followUi = null;   // repaints the Follow button in the open popup, if any
    function setFollow(target) {
        if (!target) {
            follow = false;
        } else {
            follow = true;
            followTarget = target;
            applyFollow();
        }
        paintFollow();
        dirty = true;
        draw();
    }
    function isFollowing(kind, id) {
        return !!(follow && followTarget && followTarget.kind === kind && followTarget.id === id);
    }
    function addFollowButton(parent, kind, item) {
        var wrap = document.createElement("div");
        wrap.className = "actions follow-ctl";
        var btn = document.createElement("button");
        btn.type = "button";
        var loc = document.createElement("button");
        loc.type = "button";
        loc.textContent = "Locate";
        loc.addEventListener("click", function () {
            var cur = (kind === "frame" ? frameById(item.id) : playerById(item.id)) || item;
            locate(kind === "frame" ? frameKind(cur) : "player", cur, false);
        });
        function paint() {
            var on = isFollowing(kind, item.id);
            btn.textContent = on ? "Stop following" : "Follow";
            btn.setAttribute("aria-pressed", on ? "true" : "false");
        }
        btn.addEventListener("click", function () {
            if (isFollowing(kind, item.id)) setFollow(null);
            else setFollow({ kind: kind, id: item.id });
            paint();
        });
        paint();
        followUi = paint;
        wrap.appendChild(btn);
        wrap.appendChild(loc);
        parent.appendChild(wrap);
    }

    // ---- Lists ------------------------------------------------------------------------------
    var listsEl = document.getElementById("lists");
    var listsBtn = document.getElementById("lists-open");
    var listTabsEl = document.getElementById("list-tabs");
    var listSearch = document.getElementById("list-search");
    var listBody = document.getElementById("list-body");
    var LIST_TABS = [
        { key: "loco", label: "Locos" },
        { key: "tender", label: "Tenders" },
        { key: "misc", label: "Caboose & misc" },
        { key: "freight", label: "Freight" },
        { key: "player", label: "Players" },
        { key: "industry", label: "Industries" }
    ];
    var listTab = "loco";
    try { listTab = localStorage.getItem("raillink-listtab") || "loco"; } catch (e) {}
    if (!LIST_TABS.some(function (t) { return t.key === listTab; })) listTab = "loco";

    function storageSummary(item) {
        return (item.storages || []).map(function (s) {
            var name = storageCargo(s, item);
            var max = s.max != null && Number(s.max) > 0 ? "/" + fmtAmt(s.max) : "";
            return (name ? cargoText(name) : "?") + " " + fmtAmt(s.amount) + max;
        }).join(" \u00b7 ");
    }
    function listRows(key) {
        var w = shownWorld();
        if (!w) return [];
        var rows = [];
        if (key === "player") {
            (w.players || []).forEach(function (p) {
                rows.push({ kind: "player", follow: "player", item: p, title: labelOf(p.name) || "Player", detail: labelOf(p["class"]).replace(/^BP_Player_?|_C$/g, "") });
            });
        } else if (key === "industry") {
            (w.industries || []).forEach(function (it) {
                rows.push({ kind: "industry", item: it, title: labelOf(it.name) || labelOf(it.type) || "Industry", detail: storageSummary(it) });
            });
            dedupedFacilities(w).forEach(function (it) {
                rows.push({ kind: "facility", item: it, title: labelOf(it.name) || labelOf(it.kind) || "Facility", detail: (it.stores && it.stores.length) ? storageSummary({ storages: it.stores }) : labelOf(it.kind) });
            });
        } else {
            (w.frames || []).forEach(function (f) {
                if (frameGroup(f) !== key) return;
                var bits = [prettyType(f)];
                if (labelOf(f.number)) bits.push("#" + labelOf(f.number));
                if (f.freight_type && f.freight_type !== "None") bits.push(freightLabel(f.freight_type) + " " + fmtAmt(f.freight_amount) + (f.freight_max ? "/" + fmtAmt(f.freight_max) : ""));
                else if (key === "freight") bits.push("empty");
                if (brakeFrac(f) >= 0.01) bits.push("brake " + Math.round(brakeFrac(f) * 100) + "%");
                if (f.speed != null && Math.abs(Number(f.speed)) > 0.2) bits.push(Math.abs(Number(f.speed)).toFixed(1) + " m/s");
                rows.push({ kind: frameKind(f), follow: "frame", item: f, title: frameTitle(f), detail: bits.filter(Boolean).join(" \u00b7 ") });
            });
        }
        rows.sort(function (a, b) { return a.title.localeCompare(b.title, undefined, { numeric: true }) || String(a.item.id).localeCompare(String(b.item.id)); });
        return rows;
    }
    function rowMatches(row, q) {
        if (!q) return true;
        var it = row.item;
        var hay = [row.title, row.detail, it.name, it.number, it.type, it["class"], it.kind, it.freight_type, customName(it)].map(function (v) { return String(v == null ? "" : v); }).join(" ").toLowerCase();
        return q.split(/\s+/).every(function (word) { return !word || hay.indexOf(word) >= 0; });
    }
    function renderListTabs() {
        if (!listTabsEl) return;
        listTabsEl.textContent = "";
        LIST_TABS.forEach(function (t) {
            var b = document.createElement("button");
            b.type = "button";
            b.className = "tab";
            b.textContent = t.label + " (" + listRows(t.key).length + ")";
            b.setAttribute("aria-pressed", t.key === listTab ? "true" : "false");
            b.addEventListener("click", function () {
                listTab = t.key;
                try { localStorage.setItem("raillink-listtab", listTab); } catch (e) {}
                renderLists(true);
            });
            listTabsEl.appendChild(b);
        });
    }
    // A snapshot rebuilds the lists and the coupling bar; never between a press and its click.
    var uiHoldUntil = 0;
    function uiHeld() { return Date.now() < uiHoldUntil; }
    function holdUi() { uiHoldUntil = Date.now() + 1500; }
    function releaseUi() {
        if (!uiHoldUntil) return;
        uiHoldUntil = 0;
        setTimeout(function () { renderLists(); renderConsist(); }, 40);
    }
    var listSig = "";
    function renderLists(force) {
        if (!listsEl || listsEl.hidden || !listBody) return;
        if (uiHeld() && !force) return;
        renderListTabs();
        var q = String((listSearch && listSearch.value) || "").trim().toLowerCase();
        var rows = listRows(listTab).filter(function (r) { return rowMatches(r, q); });
        var sig = listTab + "\u0001" + q + "\u0001" + (selection && selection.id) + "\u0001" + (follow && followTarget ? followTarget.kind + followTarget.id : "") + "\u0001" +
            rows.map(function (r) { return r.item.id + "|" + r.title + "|" + r.detail; }).join("\u0002");
        if (sig === listSig && !force && listBody.children && listBody.children.length) return;
        listSig = sig;
        var keep = listBody.scrollTop || 0;
        listBody.textContent = "";
        if (!rows.length) {
            var none = document.createElement("p");
            none.className = "note";
            none.textContent = shownWorld() ? (q ? "Nothing matches \u201c" + q + "\u201d." : "None in this world.") : "Waiting for world.json.";
            listBody.appendChild(none);
        }
        rows.forEach(function (row) {
            var line = document.createElement("div");
            line.className = "lrow" + (selection && selection.id === row.item.id ? " sel" : "");
            var text = document.createElement("button");
            text.type = "button";
            text.className = "lname";
            text.title = "Locate and open";
            var sw = document.createElement("i");
            sw.className = "swatch";
            sw.style.background = rowSwatch(row);
            var strong = document.createElement("strong");
            strong.textContent = row.title;
            var small = document.createElement("small");
            small.textContent = row.detail || "";
            text.appendChild(sw);
            text.appendChild(strong);
            text.appendChild(small);
            text.addEventListener("click", function () { locate(row.kind, row.item, true); renderLists(); });
            line.appendChild(text);
            var loc = document.createElement("button");
            loc.type = "button";
            loc.textContent = "Locate";
            loc.addEventListener("click", function () { locate(row.kind, row.item, true); renderLists(); });
            line.appendChild(loc);
            if (row.follow) {
                var fb = document.createElement("button");
                fb.type = "button";
                var on = isFollowing(row.follow, row.item.id);
                fb.textContent = on ? "Stop" : "Follow";
                fb.title = on ? "Stop following" : "Follow on the map";
                fb.setAttribute("aria-pressed", on ? "true" : "false");
                fb.addEventListener("click", function () {
                    if (isFollowing(row.follow, row.item.id)) setFollow(null);
                    else setFollow({ kind: row.follow, id: row.item.id });
                    renderLists();
                });
                line.appendChild(fb);
            }
            listBody.appendChild(line);
        });
        listBody.scrollTop = keep;
    }
    function rowSwatch(row) {
        if (row.kind === "engine") return colors.locos;
        if (row.kind === "car") return carBaseColor(row.item);
        if (row.kind === "player") return "#4f8cff";
        if (row.kind === "facility") return "#6a8caf";
        return "#7d9a6a";
    }
    function setLists(open) {
        if (!listsEl) return;
        listsEl.hidden = !open;
        if (listsBtn) listsBtn.setAttribute("aria-pressed", open ? "true" : "false");
        if (open) {
            if (typeof setSettings === "function") setSettings(false);
            renderLists();
        }
    }

    // ---- Coupling bar --------------------------------------------------------------------------
    // The consist of the selected frame, walked through coupled_front / coupled_rear. Links are per car
    // (a car may be turned round), so from each car the onward link is whichever one does not point back.
    var consistEl = document.getElementById("consist");
    var consistSig = "";
    function walkConsist(start, firstId, byId, seen) {
        var out = [];
        var prev = start.id;
        var id = firstId;
        var end = "open";
        while (id) {
            var cur = byId[id];
            if (!cur) { end = "unknown"; break; }
            if (seen[cur.id]) { end = "loop"; break; }
            if (out.length >= CONSIST_WALK_CAP) { end = "cap"; break; }
            seen[cur.id] = true;
            out.push(cur);
            var next;
            if (cur.coupled_front === prev) next = cur.coupled_rear;
            else if (cur.coupled_rear === prev) next = cur.coupled_front;
            else { end = "oneway"; break; }
            prev = cur.id;
            id = next;
        }
        return { cars: out, end: id ? end : "open" };
    }
    function consistOf(item) {
        var w = shownWorld();
        var byId = {};
        ((w && w.frames) || []).forEach(function (f) { byId[f.id] = f; });
        var me = byId[item.id] || item;
        var seen = {};
        seen[me.id] = true;
        var front = walkConsist(me, me.coupled_front, byId, seen);
        var rear = walkConsist(me, me.coupled_rear, byId, seen);
        var c = { cars: front.cars.slice().reverse().concat([me]).concat(rear.cars), frontEnd: front.end, rearEnd: rear.end, me: me };
        var o = orderConsist(c, byId);
        c.cars = o.cars;
        c.frontEnd = o.frontEnd;
        c.rearEnd = o.rearEnd;
        c.lead = o.lead;
        c.leadPlayer = o.leadPlayer;
        c.reason = o.reason;
        return c;
    }
    var END_TEXT = {
        open: "\u22a3 uncoupled",
        unknown: "? linked car not in snapshot",
        loop: "\u21ba loop",
        cap: "\u2026 more",
        oneway: "\u26a0 link not returned"
    };
    function renderConsist() {
        if (!consistEl) return;
        var sel = selection;
        if (!sel || !(sel.kind === "engine" || sel.kind === "car")) {
            consistEl.hidden = true;
            consistEl.textContent = "";
            return;
        }
        var live = frameById(sel.id);
        if (!live) { consistEl.hidden = true; return; }
        if (uiHeld()) return;
        var c = consistOf(live);
        var csig = live.id + "\u0001" + c.frontEnd + c.rearEnd + "\u0001" + c.cars.map(function (f) {
            return f.id + "|" + frameName(f, "") + "|" + labelOf(f.number) + "|" + Math.round(brakeFrac(f) * 100) + "|" + carLoadFrac(f) + "|" + f.freight_type + "|" + f.mass_kg + "|" + f.freight_mass_kg + "|" + f.coupled_front + "|" + f.coupled_rear + "|" + f.te_lbf + "|" + f.te_current + "|" + f.drivers_force_n + "|" + f.slippery + "|" + f.pitch + "|" + f.loco_pitch_angle;
        }).join("\u0002") + "\u0001" + consistUncoupleMsg + "\u0001" + (c.lead ? c.lead.id : "") + c.reason + "\u0001" + rollResistPct + "\u0001" + trackKey;
        if (csig === consistSig && !consistEl.hidden && consistEl.children && consistEl.children.length) return;
        consistSig = csig;
        consistEl.textContent = "";
        var head = document.createElement("div");
        head.className = "consist-head";
        var locos = c.cars.filter(function (f) { return f.loco; }).length;
        var braked = c.cars.filter(function (f) { return brakeFrac(f) >= 0.5; }).length;
        var tons = summarizeTonnage(c.cars);
        var line = document.createElement("div");
        if (c.cars.length === 1) line.textContent = "Not coupled to anything";
        else line.textContent = "Train: " + c.cars.length + " frames (" + locos + " loco" + (locos === 1 ? "" : "s") + ")" + (braked ? " \u00b7 " + braked + " braked" : "") + " \u00b7 " + orderNote(c);
        head.appendChild(line);
        var tline = document.createElement("div");
        tline.className = "consist-tonnage" + (tons.missing ? " missing" : "");
        tline.textContent = tons.text;
        tline.title = tons.title;
        head.appendChild(tline);
        var phys = document.createElement("div");
        phys.className = "consist-physics";
        fillPhysics(phys, c);
        head.appendChild(phys);
        var urow = document.createElement("div");
        urow.className = "consist-uncouple";
        var uwhy = uncoupleWhy();
        ["front", "rear"].forEach(function (end) {
            var btn = document.createElement("button");
            btn.type = "button";
            btn.className = "consist-uncouple-" + end;
            btn.textContent = end === "front" ? "Uncouple front" : "Uncouple rear";
            var linked = end === "front" ? live.coupled_front : live.coupled_rear;
            btn.disabled = !!uwhy || !linked || /^Sending /.test(consistUncoupleMsg);
            btn.title = uwhy || (!linked ? "That end of the selected car is already uncoupled." : "Opens the selected car's " + end + " coupler (host only).");
            btn.addEventListener("click", function () {
                if (btn.disabled) return;
                consistUncoupleMsg = "Sending uncouple_car (" + end + ")\u2026";
                sendCommand("uncouple_car", { id: live.id, end: end }, {
                    timeoutMs: 8000,
                    onAck: function (ev) {
                        consistUncoupleMsg = ev ? ((ev.ok ? "Done: " : "Failed: ") + (ev.msg || "")) : "No answer from the game yet. Check the game is running and you are the host.";
                        consistSig = "";
                        try { renderConsist(); } catch (e) {}
                    }
                });
                consistSig = "";
                try { renderConsist(); } catch (e) {}
            });
            urow.appendChild(btn);
        });
        if (uwhy) {
            var un = document.createElement("span");
            un.className = "note small";
            un.textContent = uwhy;
            urow.appendChild(un);
        }
        if (consistUncoupleMsg) {
            var um = document.createElement("span");
            um.className = "note small consist-uncouple-msg";
            um.textContent = consistUncoupleMsg;
            urow.appendChild(um);
        }
        head.appendChild(urow);
        consistEl.appendChild(head);
        var strip = document.createElement("div");
        strip.className = "consist-strip";
        function endMark(kind, side) {
            var e = document.createElement("span");
            e.className = "cend " + kind + " " + side;
            e.textContent = END_TEXT[kind] || kind;
            e.title = kind === "open" ? "Uncoupled end" : END_TEXT[kind];
            strip.appendChild(e);
        }
        endMark(c.frontEnd, "front");
        c.cars.forEach(function (f, i) {
            if (i > 0) {
                var link = document.createElement("span");
                link.className = "clink";
                link.textContent = "\u2013";
                strip.appendChild(link);
            }
            var chip = document.createElement("button");
            chip.type = "button";
            var bf = brakeFrac(f);
            chip.className = "chip" + (f.id === live.id ? " sel" : "") + (f.loco ? " loco" : "") + (bf >= 0.01 ? " braked" : "") + (c.lead && f.id === c.lead.id ? " lead" : "");
            var sw = document.createElement("i");
            sw.className = "swatch";
            sw.style.background = f.loco ? colors.locos : carBaseColor(f);
            var lf = carLoadFrac(f);
            if (!f.loco && lf != null) sw.style.boxShadow = "inset 0 -" + Math.round(10 * lf) + "px 0 rgba(255,255,255,0.55)";
            var t = document.createElement("span");
            var num = labelOf(f.number);
            var nm = frameName(f, prettyType(f, true));
            t.textContent = (nm.length > 16 ? nm.slice(0, 15) + "\u2026" : nm) + (num && nm.indexOf(num) < 0 ? " " + num : "");
            chip.appendChild(sw);
            chip.appendChild(t);
            if (c.lead && f.id === c.lead.id) {
                var lm = document.createElement("span");
                lm.className = "lead-mark";
                lm.textContent = "\u25b2 lead";
                chip.appendChild(lm);
            }
            if (bf >= 0.01) chip.style.borderBottomColor = "rgba(" + BRAKE_RGB.join(",") + "," + Math.max(0.35, bf).toFixed(2) + ")";
            chip.title = frameTitle(f) + " \u00b7 " + prettyType(f) + (f.freight_type && f.freight_type !== "None" ? " \u00b7 " + freightLabel(f.freight_type) + " " + fmtAmt(f.freight_amount) : "") + " \u00b7 " + brakeText(f);
            chip.addEventListener("click", function () {
                var cur = frameById(f.id) || f;
                var p = worldToScreen(cur.x, cur.y);
                if (!onScreen(p, -40)) { view.cx = Number(cur.x); view.cy = Number(cur.y); }
                openHit({ kind: frameKind(cur), item: cur });
            });
            strip.appendChild(chip);
        });
        endMark(c.rearEnd, "rear");
        var keepLeft = consistEl.dataset ? Number(consistEl.dataset.scroll || 0) : 0;
        var sameTrain = consistEl.dataset && consistEl.dataset.train === c.cars.map(function (f) { return f.id; }).join(",");
        consistEl.appendChild(strip);
        consistEl.hidden = false;
        // keep the selected chip in view; keep the user's scroll while the train and selection stay the same
        try {
            var selChip = null;
            for (var k = 0; k < strip.children.length; k++) if (/\bsel\b/.test(strip.children[k].className || "")) selChip = strip.children[k];
            if (sameTrain && consistEl.dataset.sel === live.id) strip.scrollLeft = keepLeft;
            else if (selChip && strip.clientWidth) strip.scrollLeft = Math.max(0, selChip.offsetLeft - strip.offsetLeft - strip.clientWidth / 2 + selChip.offsetWidth / 2);
            strip.addEventListener("scroll", function () { consistEl.dataset.scroll = String(strip.scrollLeft); });
            consistEl.dataset.train = c.cars.map(function (f) { return f.id; }).join(",");
            consistEl.dataset.sel = live.id;
            consistEl.dataset.scroll = String(strip.scrollLeft);
        } catch (e) {}
    }

    function playerZ() {
        // XZX-60: the local (host) player when the mod marks it (players[].local), else the first player.
        var players = world && world.players || [];
        var me = null;
        for (var i = 0; i < players.length; i++) if (players[i] && players[i].local === true) { me = players[i]; break; }
        if (!me) me = players[0];
        if (!me || me.z == null) return 0;
        return Number(me.z);
    }

    // XZX-60: estimate of the ground height (world cm) at x/y from what the map already has: track splines from
    // world_tracks.json (sampled) and industries, facilities, turntables, frames and players from world.json.
    // The nearest known point within 30 m (98 ft) is the estimate; farther away, the highest known point within
    // 150 m (492 ft), so the fallback drops from above. null when nothing is known nearby. The mod does its own
    // ground trace and check; this is a hint for it (args.ground_z) and keeps older mods closer to the ground.
    function teleportGroundZ(x, y) {
        var NEAR = 3000, LOCAL = 15000;
        var best = null, bestD = Infinity, localMax = null;
        function add(px, py, pz) {
            px = Number(px); py = Number(py); pz = Number(pz);
            if (!isFinite(px) || !isFinite(py) || !isFinite(pz)) return;
            var d = Math.sqrt((px - x) * (px - x) + (py - y) * (py - y));
            if (d < bestD) { bestD = d; best = pz; }
            if (d <= LOCAL && (localMax == null || pz > localMax)) localMax = pz;
        }
        var list = (tracks && tracks.tracks) || [];
        list.forEach(function (tr) {
            var g = pieceGeom(tr);
            if (!g) { if (tr) add(tr.x, tr.y, tr.z); return; }
            var len = Math.sqrt(Math.pow(g.p1.x - g.p0.x, 2) + Math.pow(g.p1.y - g.p0.y, 2));
            var n = Math.max(2, Math.min(40, Math.ceil(len / 500) + 1));
            for (var i = 0; i <= n; i++) { var p = splineAt(g, i / n); add(p.x, p.y, p.z); }
        });
        ["frames", "industries", "facilities", "turntables", "players", "switches"].forEach(function (k) {
            ((world && world[k]) || []).forEach(function (o) { if (o) add(o.x, o.y, o.z); });
        });
        if (best == null) return null;
        if (bestD <= NEAR) return best;
        return localMax != null ? localMax : best;
    }

    function applyFollow() {
        if (!follow || drag) return;
        var t = followItem();
        if (!t || t.x == null || t.y == null) return;
        view.cx = Number(t.x);
        view.cy = Number(t.y);
        dirty = true;
    }

    function describeWorld() {
        if (!world) {
            setStatus("Waiting for world.json");
            if (waitReason === "stale") setHint("The last snapshot is not live. Start Railroads Online and load a world. Closing this page leaves the game alone.");
            else setHint("Start Railroads Online and load a world. Closing this page leaves the game alone.");
            return;
        }
        if (world.in_menu) {
            setStatus("In the menu");
            setHint("Waiting for a loaded world.");
            return;
        }
        if (world.grace) {
            setStatus((world.level || "World") + " is loading");
            setHint("The map fills in after the grace period.");
            return;
        }
        var players = (world.players || []).length;
        var frames = (world.frames || []).length;
        var host = world.host === false ? "client" : "host";
        var ground = activeGround();
        var groundName = groundLabel(ground);
        setStatus((world.level || "World") + " · " + host + " · seq " + world.seq + " · " + frames + " frames · " + players + " players" + (liveOk() ? "" : " \u00b7 not live") + (groundName ? " · " + groundName : ""));
        if (teleportMode) setHint("Teleport mode. Click the map. You land just above the ground there.");
        else if (ground && ground.img && oldImgs[ground.img] && oldImgs[ground.img].state === "missing") setHint("RRMap\\public\\bg\\" + ground.img + ".jpg is missing. Pull the prototype branch again.");
        else if (!ground && groundChoice !== "none") {
            if (gameManifestState === "missing") setHint(gameArtHint());
            else if (gameManifestState === "loading") setHint("Loading the game map images.");
            else setHint((world.level || "This world") + " has no game map image. Tracks are from the live world. Drag to pan.");
        }
        else setHint("Click a switch or a locomotive. Drag to pan. Scroll to zoom.");
    }

    // Healthy unless a streak of bad polls is stale or has lasted past SOFT_WAIT_MS.
    function liveOk() {
        if (!failSince) return true;
        if (waitReason === "stale") return false;
        return Date.now() - failSince < SOFT_WAIT_MS;
    }

    function updateOverlay() {
        if (!staleEl) return;
        var text = "";
        if (!liveOk()) {
            if (waitReason === "stale") text = "The game has stopped exporting. Showing the last map. Restart the game if this stays.";
            else text = "Waiting for world.json. Showing the last map.";
        }
        staleEl.textContent = text;
        staleEl.hidden = !text;
    }

    // A missing, torn, stale or failed poll never clears the drawing.
    function noteFail(reason) {
        if (!failSince) failSince = Date.now();
        waitReason = reason || "missing";
        describeWorld();
        updateOverlay();
    }

    async function pollWorld() {
        if (worldBusy) return;
        worldBusy = true;
        try {
            var res = await fetch("/api/world", { cache: "no-store" });
            var body = await res.json();
            if (!res.ok || !body || body.waiting) {
                noteFail(body && body.reason);
                return;
            }
            failSince = 0;
            waitReason = "ok";
            world = body;
            try { updateLastLoco(body); } catch (e) {}
            if (!body.in_menu && !body.grace) lastLive = body;
            if (world.level && tracks && tracks.level && tracks.level !== world.level) {
                tracks = null;
                trackKey = "";
            }
            applyFollow();
            describeWorld();
            if (selection && selection.id) refreshSelection();
            try { renderConsist(); renderLists(); paintFollow(); } catch (e) {}
            try {
                var typeSig = (body.frames || []).filter(function (f) { return !f.loco; }).map(function (f) { return prettyType(f); }).sort().join(",");
                if (typeSig !== lastTypeSig) { lastTypeSig = typeSig; renderLayers(); }
            } catch (e) {}
            try { tidyNames(); } catch (e) {}
            updateOverlay();
            dirty = true;
            draw();
        } catch (e) {
            noteFail("missing");
        } finally {
            worldBusy = false;
        }
    }

    function refreshSelection() {
        if (!selection || !world || !selection.kind) return;
        if (selection.kind === "car" || selection.kind === "engine") {
            var live = frameById(selection.id);
            if (live) {
                if (brakeUi && selection.kind === "car") {
                    // The toggle must follow the snapshot even while the clicked button still has focus.
                    selection.brake = live.brake;
                    if (brakeRowEl) brakeRowEl.textContent = Math.round(brakeFrac(live) * 100) + "%";
                    paintBrakeToggle(live);
                }
                paintUncouple(live);
                paintTonnage(live);
            }
        }
        if (panel.contains(document.activeElement)) return;
        var lists = {
            switch: worldSwitches(world),
            engine: world.frames,
            car: world.frames,
            industry: world.industries,
            facility: world.facilities,
            player: world.players,
        };
        var list = lists[selection.kind] || [];
        var fresh = null;
        for (var i = 0; i < list.length; i++) {
            if (list[i].id === selection.id) fresh = list[i];
        }
        if (!fresh) return;
        selection.x = fresh.x;
        selection.y = fresh.y;
        if ((selection.kind === "engine" || selection.kind === "car") && brakeRowEl) {
            selection.brake = fresh.brake;
            brakeRowEl.textContent = Math.round(brakeFrac(fresh) * 100) + "%";
            if (suppliesEl) {
                try { renderSupplies(fresh, suppliesEl); } catch (e) {}
            }
        }
        if (selection.kind === "switch" && fresh.state !== selection.state) {
            fresh.kind = "switch";
            openSwitch(fresh);
        }
        dirty = true;
    }

    async function pollTracks() {
        if (tracksBusy) return;
        tracksBusy = true;
        try {
            var res = await fetch("/api/tracks", { cache: "no-store" });
            var body = await res.json();
            if (!res.ok || !body || body.waiting || !Array.isArray(body.tracks)) return;
            // seq restarts at 1 on every game boot, so the key needs boot_id too.
            var key = String(body.boot_id) + ":" + String(body.seq);
            if (key === trackKey) return;
            trackKey = key;
            var have = tracks && tracks.tracks && tracks.tracks.length;
            // An empty list from a menu or grace export must not erase the drawn track of the same level.
            if (!body.tracks.length && have && (!body.level || !tracks.level || body.level === tracks.level)) return;
            tracks = body;
            try { renderLayers(); } catch (e) {}
            dirty = true;
            draw();
        } catch (e) {
        } finally {
            tracksBusy = false;
        }
    }

    async function pollEvents() {
        var res = await fetch("/api/events?after=" + lastEventSeq, { cache: "no-store" });
        var body = await res.json();
        (body.events || []).forEach(function (ev) {
            if (Number(ev.seq) > lastEventSeq) lastEventSeq = Number(ev.seq);
            if (!pending || ev.type !== "ack" || Number(ev.id) !== pending.id) return;
            if (pending.boot && ev.boot_id && ev.boot_id !== pending.boot) return;
            setHint((ev.ok ? "Ok" : "Failed") + ": " + (ev.msg || ev.cmd));
            var cb = pending.onAck;
            pending = null;
            if (cb) { try { cb(ev); } catch (e) {} }
        });
        if (pending && Date.now() > pending.until) {
            setHint("No ack yet for " + pending.cmd + ".");
            var late = pending.onAck;
            pending = null;
            if (late) { try { late(null); } catch (e) {} }
        }
    }

    function clickMap(ev) {
        var rect = canvas.getBoundingClientRect();
        var sx = ev.clientX - rect.left;
        var sy = ev.clientY - rect.top;
        if (teleportMode) {
            hideChooser();
            var spot = screenToWorld(sx, sy);
            var tpArgs = { x: spot.x, y: spot.y, z: playerZ() };
            var gz = teleportGroundZ(spot.x, spot.y);
            if (gz != null && isFinite(gz)) tpArgs.ground_z = Math.round(gz * 10) / 10;
            sendCommand("teleport", tpArgs);
            return;
        }
        if (routeUI && routeUI.picking()) {
            hideChooser();
            if (routeUI.click(sx, sy)) return;
        }
        if (routeUI && routeUI.clickMark && routeUI.clickMark(sx, sy)) {
            hideChooser();
            return;
        }
        if (!world) return;
        var hit = hitAt(sx, sy);
        if (!hit) {
            clearPanel();
            return;
        }
        if (hit.many) {
            openChooser(hit.many, ev);
            return;
        }
        hideChooser();
        openHit(hit);
    }

    canvas.addEventListener("pointerdown", function (ev) {
        drag = { x: ev.clientX, y: ev.clientY, cx: view.cx, cy: view.cy, moved: false };
        canvas.setPointerCapture(ev.pointerId);
    });
    canvas.addEventListener("pointermove", function (ev) {
        if (!drag) return;
        var dx = ev.clientX - drag.x;
        var dy = ev.clientY - drag.y;
        if (Math.hypot(dx, dy) > 4) drag.moved = true;
        if (!drag.moved) return;
        if (follow) setFollow(null);
        var shifted = screenToWorld(view.w / 2 - dx, view.h / 2 - dy, drag.cx, drag.cy);
        var origin = screenToWorld(view.w / 2, view.h / 2, drag.cx, drag.cy);
        view.cx = drag.cx + (shifted.x - origin.x);
        view.cy = drag.cy + (shifted.y - origin.y);
        dirty = true;
        draw();
    });
    var hoverTipAt = 0;
    canvas.addEventListener("pointermove", function (ev) {
        if (drag || teleportMode || !world) return;
        var now = Date.now();
        if (now - hoverTipAt < 80) return;
        hoverTipAt = now;
        var rect = canvas.getBoundingClientRect();
        var hx = ev.clientX - rect.left, hy = ev.clientY - rect.top;
        var hits = collectHits(hx, hy).filter(function (h) { return h.kind === "engine" || h.kind === "car"; });
        var tip = "";
        if (hits.length) {
            var f = hits[0].item;
            tip = (f.loco ? "Loco · " : "Car · ") + (frameName(f, labelOf(f.type)) || "frame") + (customName(f) && gameLabel(f) ? " (" + gameLabel(f) + ")" : "") + " · " + brakeText(f);
        }
        // XZX-64: hover text for a crane / chute or an unload point (industry and cargo)
        if (!hits.length && loadersUI && !teleportMode) {
            var hl = loadersUI.hit(hx, hy, hitRadius("industry", 10));
            var hu = !hl && loadersUI.hitUnload ? loadersUI.hitUnload(hx, hy, hitRadius("industry", 11)) : null;
            if (hl) tip = hl.label + " · loads " + window.RailLoaders.cargoLabel(hl.cargo);
            else if (hu) tip = hu.label + " · takes " + window.RailLoaders.cargosText(hu) + (hu.approx ? " · at the industry centre" : "");
        }
        if (canvas.title !== tip) canvas.title = tip;
    });
    canvas.addEventListener("pointerup", function (ev) {
        var moved = drag && drag.moved;
        drag = null;
        canvas.classList.remove("drag");
        if (!moved) clickMap(ev);
    });
    canvas.addEventListener("pointerdown", function () { canvas.classList.add("drag"); });
    canvas.addEventListener("wheel", function (ev) {
        ev.preventDefault();
        var rect = canvas.getBoundingClientRect();
        var sx = ev.clientX - rect.left;
        var sy = ev.clientY - rect.top;
        var before = screenToWorld(sx, sy);
        view.zoom = Math.min(14, Math.max(7, view.zoom + (ev.deltaY < 0 ? 0.25 : -0.25)));
        var after = screenToWorld(sx, sy);
        view.cx += before.x - after.x;
        view.cy += before.y - after.y;
        dirty = true;
        draw();
    }, { passive: false });

    var settingsEl = document.getElementById("settings");
    var settingsBtn = document.getElementById("settings-open");
    function setSettings(open) {
        settingsEl.hidden = !open;
        if (open && listsEl && !listsEl.hidden) setLists(false);
        settingsBtn.setAttribute("aria-pressed", open ? "true" : "false");
    }
    function bindColor(id, key) {
        var input = document.getElementById(id);
        input.value = colors[key];
        input.addEventListener("input", function () {
            if (!/^#[0-9a-fA-F]{6}$/.test(input.value)) return;
            colors[key] = input.value;
            saveColors();
            dirty = true;
            draw();
        });
    }
    bindColor("color-tracks", "tracks");
    bindColor("color-switches", "switches");
    bindColor("color-locos", "locos");
    settingsBtn.addEventListener("click", function () { setSettings(settingsEl.hidden); });
    document.getElementById("settings-close").addEventListener("click", function () { setSettings(false); });
    if (chooserEl) {
        var chooserClose = document.getElementById("chooser-close");
        if (chooserClose) chooserClose.addEventListener("click", function () { hideChooser(); dirty = true; draw(); });
    }

    document.getElementById("colors-reset").addEventListener("click", function () {
        Object.keys(defaultColors).forEach(function (key) { colors[key] = defaultColors[key]; });
        saveColors();
        document.getElementById("color-tracks").value = colors.tracks;
        document.getElementById("color-switches").value = colors.switches;
        document.getElementById("color-locos").value = colors.locos;
        dirty = true;
        draw();
    });

    var brakeBox = document.getElementById("brake-tint");
    if (brakeBox) {
        brakeBox.checked = showBrakeTint;
        brakeBox.addEventListener("change", function () {
            showBrakeTint = !!brakeBox.checked;
            try { localStorage.setItem("raillink-braketint", showBrakeTint ? "1" : "0"); } catch (e) {}
            dirty = true;
            draw();
        });
    }

    var legsBox = document.getElementById("switch-legs");
    if (legsBox) {
        legsBox.checked = showSwitchLegs;
        legsBox.addEventListener("change", function () {
            showSwitchLegs = !!legsBox.checked;
            try { localStorage.setItem("raillink-switchlegs", showSwitchLegs ? "1" : "0"); } catch (e) {}
            dirty = true;
            draw();
        });
    }

    var rrInput = document.getElementById("rolling-resistance");
    if (rrInput) {
        rrInput.value = String(rollResistPct);
        rrInput.addEventListener("change", function () {
            var v = parseFloat(rrInput.value);
            if (!isFinite(v) || v < 0 || v > 5) { rrInput.value = String(rollResistPct); return; }
            rollResistPct = v;
            try { localStorage.setItem("raillink-rolling-resistance", String(v)); } catch (e) {}
            consistSig = "";
            try { renderConsist(); } catch (e) {}
            if (selection && selection.id) { var lf = frameById(selection.id); if (lf) paintTonnage(lf); }
        });
    }
    var iconSelect = document.getElementById("icon-set");
    if (iconSelect) {
        iconSelect.value = iconChoice;
        iconSelect.addEventListener("change", function () {
            iconChoice = ICON_CHOICES.indexOf(iconSelect.value) >= 0 ? iconSelect.value : "custom";
            try { localStorage.setItem("raillink-icons", iconChoice); } catch (e) {}
            dirty = true;
            draw();
        });
    }

    // XZX-55: theme controls (top bar and Settings) and the dark-mode background dim slider.
    (function () {
        var T = window.RRTheme;
        if (!T) return;
        var sels = [document.getElementById("theme"), document.getElementById("theme-settings")].filter(Boolean);
        var dim = document.getElementById("theme-dim");
        var dimVal = document.getElementById("theme-dim-val");
        var dimLabel = dim && dim.closest ? dim.closest("label") : null;
        function sync() {
            var st = T.state;
            sels.forEach(function (s) { s.value = st.mode; });
            if (dim) {
                dim.value = String(st.dim);
                dim.disabled = st.theme !== "dark";
            }
            if (dimVal) dimVal.textContent = st.dim + "%";
            if (dimLabel) dimLabel.classList.toggle("inactive", st.theme !== "dark");
            dirty = true;
            draw();
        }
        sels.forEach(function (s) {
            s.addEventListener("change", function () { T.setMode(s.value); });
        });
        if (dim) dim.addEventListener("input", function () { T.setDim(dim.value); });
        T.onChange(sync);
        sync();
    })();

    var groundSelect = document.getElementById("ground");
    if (groundSelect) {
        groundSelect.value = groundChoice;
        groundSelect.addEventListener("change", function () {
            groundChoice = groundSelect.value || "auto";
            try { localStorage.setItem("raillink-ground", groundChoice); } catch (e) {}
            describeWorld();
            dirty = true;
            draw();
        });
    }

    followBtn.addEventListener("click", function () {
        if (follow) setFollow(null);
        else setFollow({ kind: "player", id: null });
        renderLists();
    });
    window.addEventListener("keydown", function (ev) {
        if (ev && ev.key === "Escape" && follow && !(document.activeElement && /^(INPUT|SELECT|TEXTAREA)$/.test(document.activeElement.tagName || ""))) {
            setFollow(null);
            renderLists();
        }
    });
    if (listsBtn) listsBtn.addEventListener("click", function () { setLists(listsEl.hidden); });
    var listsClose = document.getElementById("lists-close");
    if (listsClose) listsClose.addEventListener("click", function () { setLists(false); });
    if (listSearch) listSearch.addEventListener("input", function () { renderLists(true); });
    if (layersBtn) layersBtn.addEventListener("click", function () { setLayers(layersEl.hidden); });
    var layersClose = document.getElementById("layers-close");
    if (layersClose) layersClose.addEventListener("click", function () { setLayers(false); });
    if (layerState.open) setLayers(true);
    [listsEl, consistEl, layersEl].forEach(function (el) { if (el) el.addEventListener("pointerdown", holdUi); });
    window.addEventListener("pointerup", releaseUi);
    window.addEventListener("pointercancel", releaseUi);
    teleportBtn.addEventListener("click", function () {
        teleportMode = !teleportMode;
        teleportBtn.setAttribute("aria-pressed", teleportMode ? "true" : "false");
        canvas.classList.toggle("teleport", teleportMode);
        describeWorld();
    });
    document.getElementById("zoom-in").addEventListener("click", function () {
        view.zoom = Math.min(14, view.zoom + 0.5);
        dirty = true;
        draw();
    });
    document.getElementById("zoom-out").addEventListener("click", function () {
        view.zoom = Math.max(7, view.zoom - 0.5);
        dirty = true;
        draw();
    });
    document.getElementById("close").addEventListener("click", clearPanel);

    window.addEventListener("resize", function () { resize(); draw(); });
    paintFollow();
    resize();
    preloadIcons();
    loadNames();
    describeWorld();
    draw();

    function pushLive() {
        return !!push.es && Date.now() - push.last < 5000;
    }

    function showTransport() {
        var el = document.getElementById("transport");
        if (!el) return;
        var text = "polling";
        var title = "No live stream from the map server; the page polls every second.";
        if (pushLive()) {
            text = push.transport === "hub" ? "live · hub" : "live · files";
            title = push.transport === "hub" ? "Updates are pushed through the RailLink hub." : "Updates are pushed by the map server watching the bridge files (no hub).";
        }
        el.textContent = text;
        el.title = title;
    }

    function pushWorld() {
        push.last = Date.now();
        if (worldBusy) { push.again = true; return; }
        pollWorld().catch(function () {}).then(function () {
            if (push.again) { push.again = false; pollWorld().catch(function () {}); }
        });
    }

    function startPush() {
        if (typeof EventSource === "undefined") return;
        var es;
        try { es = new EventSource("/api/stream"); } catch (e) { return; }
        push.es = es;
        es.addEventListener("world", pushWorld);
        es.addEventListener("tracks", function () { push.last = Date.now(); pollTracks().catch(function () {}); });
        es.addEventListener("events", function () { push.last = Date.now(); pollEvents().catch(function () {}); });
        es.addEventListener("status", function (e) {
            push.last = Date.now();
            try { push.transport = String(JSON.parse(e.data).transport || ""); } catch (err) {}
            showTransport();
        });
        es.onerror = function () { showTransport(); };
    }

    var slowTick = 0;
    setInterval(function () {
        slowTick += 1;
        showTransport();
        if (!pushLive() || slowTick % 5 === 0) pollWorld().catch(function () {});
    }, 1000);
    setInterval(function () { pollTracks().catch(function () {}); }, 5000);
    var eventTick = 0;
    setInterval(function () {
        eventTick += 1;
        if (!pushLive() || eventTick % 10 === 0) pollEvents().catch(function () {});
    }, 400);
    startPush();
    setInterval(updateOverlay, 1000);
    loadGameManifest();
    pollWorld().catch(function () {});
    pollTracks().catch(function () {});

    // ---- XZX-34: read-only API for the Industries / Cargo board (public/industries-ui.js) ------------
    // Keep this block self-contained. The board only reads the snapshot and asks the map to pan; it never
    // sends a command, so it is the same for the host and for shared view / full sessions.
    var flyId = 0;
    function flyTo(kind, item) {
        if (!item || item.x == null || item.y == null) { setHint("No position for that item in the snapshot."); return; }
        if (follow && !(followTarget && followTarget.id && followTarget.id === item.id)) setFollow(null);
        var live = kind === "car" || kind === "engine";
        function now() { return (live && frameById(item.id)) || item; }
        var mine = ++flyId;
        var x0 = view.cx, y0 = view.cy, z0 = view.zoom;
        var z1 = Math.min(14, Math.max(z0, 12.5));
        var reduce = false;
        try { reduce = !!(window.matchMedia && window.matchMedia("(prefers-reduced-motion: reduce)").matches); } catch (e) {}
        var dur = reduce ? 0 : Math.min(900, 280 + Math.hypot(Number(item.x) - x0, Number(item.y) - y0) / 80);
        var t0 = Date.now();
        flash = { id: item.id, until: t0 + dur + 3200 };
        if (!flashTimer) flashTimer = setTimeout(flashTick, 90);
        function step() {
            if (mine !== flyId || drag) return;   // a newer jump, or the user took the map
            var p = now();
            var k = dur ? Math.min(1, (Date.now() - t0) / dur) : 1;
            var e = k < 0.5 ? 2 * k * k : 1 - Math.pow(-2 * k + 2, 2) / 2;
            view.cx = x0 + (Number(p.x) - x0) * e;
            view.cy = y0 + (Number(p.y) - y0) * e;
            view.zoom = z0 + (z1 - z0) * e;
            dirty = true;
            draw();
            if (k < 1) requestAnimationFrame(step);
            else openHit({ kind: kind, item: p });
        }
        step();
    }
    P.board = {
        world: shownWorld, frameById: frameById, labelOf: labelOf, freightLabel: freightLabel,
        storageCargo: storageCargo, frameTitle: frameTitle, flyTo: flyTo
    };
    // ---- XZX-36: cruise control / auto-stop (status from the live world.autopilot block)
    var autopilotUI = window.RailAutopilotUI ? window.RailAutopilotUI.create({
        getWorld: function () { return world; }, frameById: frameById, consistOf: consistOf, frameTitle: frameTitle,
        sendCommand: sendCommand, canCommand: canCommand, features: features, setHint: setHint,
        // XZX-45: the route shown for a train (cruise sends it so switches are lined as the train approaches)
        routeForTrain: function (id) { return routeUI && routeUI.routeForTrain ? routeUI.routeForTrain(id) : null; },
        // XZX-48: track graph + switch states for the curve profile of a cruise with no route
        trackContext: function () { return routeUI && routeUI.trackContext ? routeUI.trackContext() : null; }
    }) : null;
    P.autopilot = autopilotUI;
    // ---- XZX-37: MU sync box (public/mu.js + public/mu-ui.js), from the live world.mu block
    var muUI = window.RailMUUI ? window.RailMUUI.create({
        getWorld: function () { return world; }, frameById: frameById, frameTitle: frameTitle,
        sendCommand: sendCommand, canCommand: canCommand, features: features, setHint: setHint
    }) : null;
    P.mu = muUI;
    // ---- XZX-35: route panel (public/route.js + public/route-ui.js) -------------------------------------
    // Switch-path lining and the path grade profile. The UI draws through worldToScreen (so it follows the
    // XZX-33 turn) and lines switches with the same sendCommand("switch", { id, state }) the switch panel uses.
    var routeUI = window.RailRouteUI ? window.RailRouteUI.create({
        ctx: ctx, worldToScreen: worldToScreen, screenToWorld: screenToWorld,
        getTracks: function () { return tracks; }, getWorld: shownWorld, getSelection: function () { return selection; },
        frameById: frameById, frameTitle: frameTitle, consistOf: consistOf, summarizeTraction: summarizeTraction,
        hitAt: hitAt, hitLabel: hitLabel, canCommand: canCommand, features: features, sendCommand: sendCommand,
        setHint: setHint, redraw: function () { dirty = true; draw(); },
        routeExtras: function (panel, ctx) {
            if (autopilotUI) autopilotUI.routeExtras(panel, ctx);
            if (muUI) muUI.routeExtras(panel, ctx);
        },
        onRouteClear: autopilotUI ? autopilotUI.onRouteClear : null,
        onRoutesClear: autopilotUI ? autopilotUI.onRoutesClear : null,
        routeStatus: autopilotUI ? autopilotUI.routeStatus : null,
        centerOn: function (x, y) { if (follow) setFollow(null); view.cx = x; view.cy = y; dirty = true; draw(); }
    }) : null;
    P.route = routeUI;
    // ---- XZX-46: crane spotting (public/loaders.js + public/loaders-ui.js) -----------------------------
    var loadersUI = window.RailLoadersUI ? window.RailLoadersUI.create({
        ctx: ctx, worldToScreen: worldToScreen, onScreen: onScreen, getWorld: shownWorld, getTracks: function () { return tracks; },
        frameById: frameById, frameTitle: frameTitle, consistOf: consistOf, sendCommand: sendCommand, canCommand: canCommand,
        features: features, setHint: setHint, layerOn: layerOn, trainFor: trainForLoader,
        autopilotRole: function () { return autopilotUI && autopilotUI.role ? autopilotUI.role() : { local: true, role: "full" }; },
        redraw: function () { dirty = true; draw(); },
        reopen: function () { if (selection && (selection.kind === "loader" || selection.kind === "unload")) openLoader(selection); }
    }) : null;
    P.loaders = loadersUI;
    function drawLoaders() { if (loadersUI) loadersUI.draw(); }
    function drawRoutePath() { if (routeUI) routeUI.drawPath(); }
    function drawRouteMarks() { if (routeUI) routeUI.drawMarks(); }
})(window.RailLink);
