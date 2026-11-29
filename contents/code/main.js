/* Kuipr */

"use strict";

var DEFAULT_FLOATING = "org.kde.kcalc,kcalc,org.kde.spectacle,org.kde.polkit-kde-authentication-agent-1," +
    "polkit-kde-authentication-agent-1,org.kde.plasmashell,plasmashell,org.kde.krunner,krunner," +
    "org.kde.yakuake,yakuake,pinentry-qt,xwaylandvideobridge";

var AREA_MAX = (typeof KWin !== "undefined" && KWin.MaximizeArea !== undefined) ? KWin.MaximizeArea : 2;

var cfg = {};
var contexts = {};       // "outputName|desktopId" -> { key, mru: [group...], shown: group|null, lastRect: rect|null }
var winState = {};       // internalId -> { win, group, maxMode, ignoreRestore, drag }
var docks = {};          // internalId -> dock Window
var watchedOutputs = [];
var busy = 0;            // > 0 while we change window state ourselves
var nextGroupId = 1;

var areaCheckTimer = null;
var areaCheckPending = false;
var areaWatchTimer = null;
var watchingAreas = false;

// ---------------------------------------------------------------- helpers

function log(msg) { if (cfg.debug) console.warn("kuipr: " + msg); }
function clamp(v, lo, hi) { return Math.max(lo, Math.min(hi, v)); }
function toBool(v) { return v === true || v === "true" || v === 1; }
function wid(w) { return String(w.internalId); }
function stateOf(w) { return w ? winState[wid(w)] : undefined; }
function removeItem(arr, item) { var i = arr.indexOf(item); if (i >= 0) arr.splice(i, 1); return i; }
function rectContains(r, p) { return p.x >= r.x && p.x < r.x + r.width && p.y >= r.y && p.y < r.y + r.height; }
function rectCopy(r) { return { x: r.x, y: r.y, width: r.width, height: r.height }; }
function withBusy(fn) { busy++; try { return fn(); } finally { busy--; } }
function setMinimized(w, value) { if (w.minimized !== value) w.minimized = value; }
function caption(w) { return w ? (w.caption + " [" + w.resourceClass + "]") : "null"; }

function rectsEqual(a, b) {
    if (!a || !b) return false;
    return Math.abs(a.x - b.x) < 0.5 &&
           Math.abs(a.y - b.y) < 0.5 &&
           Math.abs(a.width - b.width) < 0.5 &&
           Math.abs(a.height - b.height) < 0.5;
}

function makeTimer(interval, singleShot, fn) {
    if (typeof QTimer === "undefined") return null;
    try {
        var t = new QTimer();
        t.interval = interval;
        t.singleShot = singleShot;
        t.timeout.connect(fn);
        return t;
    } catch (e) {
        log("timer unavailable: " + e);
        return null;
    }
}

function connectSignal(obj, name, fn) {
    if (obj && obj[name] && typeof obj[name].connect === "function") {
        obj[name].connect(fn);
        return true;
    }
    log("signal not available: " + name);
    return false;
}

function loadConfig() {
    cfg.gap = Math.max(0, Number(readConfig("gap", 8)));
    var edge = Number(readConfig("edgeGap", -1));
    cfg.edgeGap = edge < 0 ? cfg.gap : edge;
    var panel = Number(readConfig("panelGap", -1));
    cfg.panelGap = panel < 0 ? cfg.edgeGap : panel;
    cfg.maxWindows = clamp(Number(readConfig("maxWindows", 4)) || 4, 1, 4);
    cfg.restoreOnClose = toBool(readConfig("restoreOnClose", true));
    cfg.dragPeek = toBool(readConfig("dragPeek", true));
    cfg.detachZone = Math.max(0, Number(readConfig("detachZone", 48)));
    cfg.floating = String(readConfig("floatingClasses", DEFAULT_FLOATING)).split(",")
        .map(function (s) { return s.trim().toLowerCase(); })
        .filter(function (s) { return s.length > 0; });
    cfg.debug = toBool(readConfig("debug", false));
}

// ---------------------------------------------------------------- window classification

function isPanelRelated(w) {
    if (!w) return false;
    if (w.dock) return true;
    var cls = String(w.resourceClass || "").toLowerCase();
    return cls === "plasmashell" || cls === "org.kde.plasmashell";
}

function isManageable(w) {
    if (!w || w.deleted || w.managed === false) return false;
    if (!w.normalWindow || w.transient || w.dialog || w.modal || w.specialWindow || w.popupWindow) return false;
    if (w.skipTaskbar || w.keepAbove) return false;                 // keep-above = user wants it floating
    if (w.onAllDesktops || !w.desktops || w.desktops.length !== 1 || !w.output) return false;
    if (!w.resizeable || !w.moveable) return false;
    var mn = w.minSize, mx = w.maxSize;
    if (mn && mx && mx.width > 0 && mx.height > 0 && mn.width >= mx.width && mn.height >= mx.height) return false;
    if (cfg.floating.indexOf(String(w.resourceClass || "").toLowerCase()) >= 0) return false;
    if (/picture.in.picture/i.test(String(w.caption || ""))) return false;
    return true;
}

function ctxKeyFor(w) { return w.output.name + "|" + w.desktops[0].id; }

function getCtx(w) {
    var key = ctxKeyFor(w);
    if (!contexts[key]) contexts[key] = { key: key, mru: [], shown: null, lastRect: null };
    return contexts[key];
}

// ---------------------------------------------------------------- groups

function newGroup(ctx) {
    var g = { id: nextGroupId++, ctx: ctx, windows: [], solo: null, lastActive: null, splitX: 0.5, splitY: 0.5 };
    ctx.mru.push(g);
    return g;
}

function addToGroup(w, g, index) {
    var st = track(w);
    if (st.group) removeFromGroup(w);
    if (index === undefined || index < 0 || index > g.windows.length) index = g.windows.length;
    g.windows.splice(index, 0, w);
    g.solo = null;
    st.group = g;
    log("group " + g.id + " += " + caption(w) + " (" + g.windows.length + ")");
}

function removeFromGroup(w) {
    var st = stateOf(w);
    if (!st || !st.group) return null;
    var g = st.group;
    st.group = null;
    removeItem(g.windows, w);
    if (g.solo === w) g.solo = null;
    if (g.lastActive === w) g.lastActive = null;
    if (g.windows.length === 0) {
        removeItem(g.ctx.mru, g);
        if (g.ctx.shown === g) g.ctx.shown = null;
    }
    log("group " + g.id + " -= " + caption(w) + " (" + g.windows.length + ")");
    return g;
}

function topWindow(g) {
    if (g.solo) return g.solo;
    if (g.lastActive && g.windows.indexOf(g.lastActive) >= 0) return g.lastActive;
    return g.windows[0];
}

// Put a (new) window into a group: the visible group if it has room, otherwise a new one.
function place(w) {
    track(w);
    var ctx = getCtx(w);
    var g = ctx.shown;
    if (w.minimized || !g || g.solo || g.windows.length >= cfg.maxWindows) g = newGroup(ctx);
    addToGroup(w, g);
    return g;
}

// Make `g` the visible group of its context; everything else there gets minimized.
function showGroup(g, focus) {
    if (!g || g.windows.length === 0) return;
    var ctx = g.ctx;
    withBusy(function () {
        ctx.mru.forEach(function (other) {
            if (other === g) return;
            other.windows.forEach(function (w) { setMinimized(w, true); });
        });
        g.windows.forEach(function (w) { setMinimized(w, !!g.solo && w !== g.solo); });
    });
    ctx.shown = g;
    removeItem(ctx.mru, g);
    ctx.mru.unshift(g);
    layoutGroup(g);
    if (focus && workspace.activeWindow !== focus) workspace.activeWindow = focus;
    syncWatchTimer();
}

// ---------------------------------------------------------------- geometry & panel tracking

function groupDragging(g) {
    for (var i = 0; i < g.windows.length; i++) {
        var w = g.windows[i];
        var st = stateOf(w);
        if (w.move || w.resize || (st && st.drag)) return true;
    }
    return false;
}

function hasShownGroup() {
    var keys = Object.keys(contexts);
    for (var i = 0; i < keys.length; i++) {
        var g = contexts[keys[i]].shown;
        if (g && g.windows.length > 0) return true;
    }
    return false;
}

function syncWatchTimer() {
    if (!areaWatchTimer) return;
    var need = hasShownGroup();
    if (need && !watchingAreas) {
        watchingAreas = true;
        areaWatchTimer.start();
    } else if (!need && watchingAreas) {
        watchingAreas = false;
        areaWatchTimer.stop();
    }
}

function dockEdge(fg, s) {
    var dL = Math.abs(fg.x - s.x);
    var dT = Math.abs(fg.y - s.y);
    var dR = Math.abs((s.x + s.width) - (fg.x + fg.width));
    var dB = Math.abs((s.y + s.height) - (fg.y + fg.height));
    var horiz = fg.width >= fg.height;
    if (horiz && fg.height < s.height * 0.5) {
        if (dT <= dB && dT <= 32) return "top";
        if (dB < dT && dB <= 32) return "bottom";
    }
    if (!horiz && fg.width < s.width * 0.5) {
        if (dL <= dR && dL <= 32) return "left";
        if (dR < dL && dR <= 32) return "right";
    }
    var m = Math.min(dL, dT, dR, dB);
    if (m > 32) return null;
    if (m === dB) return "bottom";
    if (m === dT) return "top";
    if (m === dL) return "left";
    return "right";
}

// All current dock (panel) windows, read live from KWin. A cached list can miss a panel whose
// window type was not set yet when it was added (e.g. after plasmashell restarts), and a missed
// panel means tiles grow into its floating margin, which makes Plasma de-float it.
function liveDocks() {
    var res = [];
    var list = workspace.stackingOrder || [];
    for (var i = 0; i < list.length; i++) {
        var w = list[i];
        if (!w || w.deleted || !w.dock) continue;
        if (!docks[wid(w)]) trackDock(w);
        res.push(w);
    }
    return res;
}

// Plasma 6 de-floats an "Always Visible" floating panel when any window intersects
// dogdeGeometryByDistance(1) (1px outside its transparent floating margin). Keeping tiles
// 1px clear of floating reserving panels prevents de-floating with the smallest possible gap.
var FLOAT_CLEARANCE = 1;

function innerRect(g) {
    var ref = g.solo || g.windows[0];
    if (!ref || ref.deleted || !ref.output || !ref.desktops || ref.desktops.length !== 1) return null;
    var s = ref.output.geometry;
    var a = workspace.clientArea(AREA_MAX, ref.output, ref.desktops[0]);
    if (!s || !a || s.width < 1 || s.height < 1 || a.width < 1 || a.height < 1) return null;

    var sL = s.x, sT = s.y, sR = s.x + s.width, sB = s.y + s.height;
    var origL = a.x, origT = a.y, origR = a.x + a.width, origB = a.y + a.height;
    var hasL = origL > sL + 0.5;
    var hasT = origT > sT + 0.5;
    var hasR = origR < sR - 0.5;
    var hasB = origB < sB - 0.5;

    // Default edges: usable area minus the configured gap.
    var L = origL + (hasL ? cfg.panelGap : cfg.edgeGap);
    var T = origT + (hasT ? cfg.panelGap : cfg.edgeGap);
    var Rt = origR - (hasR ? cfg.panelGap : cfg.edgeGap);
    var B = origB - (hasB ? cfg.panelGap : cfg.edgeGap);
    var limL = null, limT = null, limR = null, limB = null;

    // Reserving ("Always Visible") panels only: measure the gap from the panel's *visible*
    // edge (a floating panel is drawn centred inside its transparent margin), and only apply
    // FLOAT_CLEARANCE when it is actually floating (pad > 0.5). Non-reserving panels
    // (Windows Go Below, Dodge Windows, Auto Hide) set no strut and are left alone so
    // Plasma handles them natively.
    var ds = liveDocks();
    for (var i = 0; i < ds.length; i++) {
        var d = ds[i];
        if (d.hidden || d.output !== ref.output) continue;
        var fg = d.frameGeometry;
        if (!fg || fg.width < 1 || fg.height < 1) continue;
        if (fg.width >= s.width * 0.9 && fg.height >= s.height * 0.9) continue;
        var fL = fg.x, fT = fg.y, fR = fg.x + fg.width, fB = fg.y + fg.height;
        var edge = dockEdge(fg, s), strut, pad, lim;
        if (edge === "bottom" && hasB && fB >= origB && fT <= origB + 0.5 && origB - fT <= 64) {
            strut = sB - origB; pad = Math.max(0, (fg.height - strut) / 2);
            lim = fT + pad - cfg.panelGap;
            if (pad > 0.5) lim = Math.min(lim, fT - FLOAT_CLEARANCE);
            limB = limB === null ? lim : Math.min(limB, lim);
        } else if (edge === "top" && hasT && fT <= origT && fB >= origT - 0.5 && fB - origT <= 64) {
            strut = origT - sT; pad = Math.max(0, (fg.height - strut) / 2);
            lim = fB - pad + cfg.panelGap;
            if (pad > 0.5) lim = Math.max(lim, fB + FLOAT_CLEARANCE);
            limT = limT === null ? lim : Math.max(limT, lim);
        } else if (edge === "left" && hasL && fL <= origL && fR >= origL - 0.5 && fR - origL <= 64) {
            strut = origL - sL; pad = Math.max(0, (fg.width - strut) / 2);
            lim = fR - pad + cfg.panelGap;
            if (pad > 0.5) lim = Math.max(lim, fR + FLOAT_CLEARANCE);
            limL = limL === null ? lim : Math.max(limL, lim);
        } else if (edge === "right" && hasR && fR >= origR && fL <= origR + 0.5 && origR - fL <= 64) {
            strut = sR - origR; pad = Math.max(0, (fg.width - strut) / 2);
            lim = fL + pad - cfg.panelGap;
            if (pad > 0.5) lim = Math.min(lim, fL - FLOAT_CLEARANCE);
            limR = limR === null ? lim : Math.min(limR, lim);
        }
    }
    if (limL !== null) L = limL;
    if (limT !== null) T = limT;
    if (limR !== null) Rt = limR;
    if (limB !== null) B = limB;
    // Snap inward to whole pixels so rounding in applyGeometry never pushes a tile into a panel.
    L = Math.ceil(L - 0.001); T = Math.ceil(T - 0.001);
    Rt = Math.floor(Rt + 0.001); B = Math.floor(B + 0.001);
    return { x: L, y: T, width: Math.max(1, Rt - L), height: Math.max(1, B - T) };
}

function computeRects(n, R, g) {
    var G = cfg.gap;
    if (n <= 1) return [R];
    var lw = Math.round((R.width - G) * g.splitX);
    var rx = R.x + lw + G, rw = R.width - lw - G;
    if (n === 2) {
        return [{ x: R.x, y: R.y, width: lw, height: R.height },
                { x: rx, y: R.y, width: rw, height: R.height }];
    }
    var th = Math.round((R.height - G) * g.splitY);
    var by = R.y + th + G, bh = R.height - th - G;
    if (n === 3) {
        return [{ x: R.x, y: R.y, width: lw, height: R.height },
                { x: rx, y: R.y, width: rw, height: th },
                { x: rx, y: by, width: rw, height: bh }];
    }
    return [{ x: R.x, y: R.y, width: lw, height: th },
            { x: rx, y: R.y, width: rw, height: th },
            { x: R.x, y: by, width: lw, height: bh },
            { x: rx, y: by, width: rw, height: bh }];
}

function applyGeometry(w, r) {
    if (w.fullScreen || w.move || w.resize) return;
    var st = stateOf(w);
    if (st && st.maxMode !== 0) {          // never leave windows KWin-maximized; solo mode replaces that
        st.ignoreRestore = true;
        w.setMaximize(false, false);
    }
    if (w.tile) { try { w.tile = null; } catch (e) { log("cannot untile: " + e); } }
    var x = Math.round(r.x), y = Math.round(r.y);
    var width = Math.max(1, Math.round(r.width)), height = Math.max(1, Math.round(r.height));
    var f = w.frameGeometry;
    if (Math.round(f.x) === x && Math.round(f.y) === y && Math.round(f.width) === width && Math.round(f.height) === height) return;
    w.frameGeometry = { x: x, y: y, width: width, height: height };
}

function layoutGroup(g, showAll) {
    if (!g || g.windows.length === 0) return;
    var R = innerRect(g);
    if (!R) return;
    var list = (g.solo && !showAll) ? [g.solo] : g.windows.slice();
    var rects = computeRects(list.length, R, g);
    withBusy(function () { list.forEach(function (w, i) { applyGeometry(w, rects[i]); }); });
    if (cfg.debug) {
        var ref = g.solo || g.windows[0];
        var a = workspace.clientArea(AREA_MAX, ref.output, ref.desktops[0]);
        var dInfo = liveDocks().filter(function (d) { return d.output === ref.output; }).map(function (d) {
            var fg = d.frameGeometry;
            return "dock(" + fg.x + "," + fg.y + " " + fg.width + "x" + fg.height + " b=" + (fg.y + fg.height) + " hid=" + d.hidden + ")";
        }).join(" ");
        var wInfo = list.map(function (w, i) {
            var f = w.frameGeometry;
            return caption(w) + " act=" + (workspace.activeWindow === w) + " min=" + w.minimized +
                " req=" + rects[i].y + ".." + (rects[i].y + rects[i].height) +
                " got=" + f.y + ".." + (f.y + f.height);
        }).join(" | ");
        log("layout g=" + g.id + " scale=" + ref.output.scale + " area=" + a.x + "," + a.y + ".." + (a.y + a.height) +
            " R=" + R.x + "," + R.y + ".." + (R.y + R.height) + " " + dInfo + " :: " + wInfo);
    }
    if (!showAll && !groupDragging(g)) g.ctx.lastRect = rectCopy(R);
}

function checkContextAreas(force) {
    var keys = Object.keys(contexts);
    for (var i = 0; i < keys.length; i++) {
        var ctx = contexts[keys[i]];
        var g = ctx.shown;
        if (!g || g.windows.length === 0 || groupDragging(g)) continue;
        var R = innerRect(g);
        if (!R) continue;
        if (force || !rectsEqual(ctx.lastRect, R)) {
            if (!force) log("usable area changed for " + ctx.key + ": " + R.x + "," + R.y + " " + R.width + "x" + R.height);
            layoutGroup(g);
        }
    }
}

function scheduleAreaCheck() {
    if (!areaCheckTimer) {
        checkContextAreas(false);
        return;
    }
    if (!areaCheckPending) {
        areaCheckPending = true;
        areaCheckTimer.start();
    }
}

function relayoutAll() {
    checkContextAreas(true);
}

// Interactive resize of a tiled window -> new split ratios, derived from its inner edges.
function applyResize(w, g) {
    var n = g.windows.length;
    if (n < 2 || g.solo) return;
    var idx = g.windows.indexOf(w), G = cfg.gap, R = innerRect(g), f = w.frameGeometry;
    if (!R) return;
    var spanX = R.width - G, spanY = R.height - G;
    if (spanX < 1 || spanY < 1) return;
    var leftCol = (idx === 0) || (n === 4 && idx === 2);
    g.splitX = clamp((leftCol ? (f.x + f.width - R.x) : (f.x - G - R.x)) / spanX, 0.15, 0.85);
    if (n === 3 && idx > 0) g.splitY = clamp((idx === 1 ? (f.y + f.height - R.y) : (f.y - G - R.y)) / spanY, 0.15, 0.85);
    if (n === 4) g.splitY = clamp((idx < 2 ? (f.y + f.height - R.y) : (f.y - G - R.y)) / spanY, 0.15, 0.85);
}

// ---------------------------------------------------------------- per-window & panel tracking

function trackDock(w) {
    if (!w || w.deleted || !w.dock) return;
    var id = wid(w);
    if (docks[id]) return;
    docks[id] = w;
    log("dock += " + caption(w));
    connectSignal(w, "frameGeometryChanged", scheduleAreaCheck);
    connectSignal(w, "hiddenChanged", scheduleAreaCheck);
    connectSignal(w, "windowShown", scheduleAreaCheck);
    connectSignal(w, "windowHidden", scheduleAreaCheck);
    connectSignal(w, "outputChanged", scheduleAreaCheck);
    connectSignal(w, "closed", function () {
        if (docks[id]) {
            delete docks[id];
            log("dock -= " + caption(w));
            scheduleAreaCheck();
        }
    });
}

function watchOutputs() {
    var screens = workspace.screens || [];
    watchedOutputs = watchedOutputs.filter(function (o) { return screens.indexOf(o) >= 0; });
    for (var i = 0; i < screens.length; i++) {
        var out = screens[i];
        if (!out || watchedOutputs.indexOf(out) >= 0) continue;
        watchedOutputs.push(out);
        connectSignal(out, "geometryChanged", scheduleAreaCheck);
        connectSignal(out, "scaleChanged", scheduleAreaCheck);
        connectSignal(out, "enabledChanged", scheduleAreaCheck);
    }
}

function track(w) {
    var id = wid(w);
    if (winState[id]) return winState[id];
    var st = winState[id] = {
        win: w, group: null, ignoreRestore: false, drag: null, floatRect: null,
        maxMode: (typeof w.maximizeMode === "number") ? w.maximizeMode : 0
    };
    connectSignal(w, "maximizedAboutToChange", function (mode) { st.maxMode = Number(mode) || 0; });
    connectSignal(w, "maximizedChanged", function () { onMaximizedChanged(w); });
    connectSignal(w, "minimizedChanged", function () { onMinimizedChanged(w); });
    connectSignal(w, "interactiveMoveResizeStarted", function () { onDragStart(w); });
    connectSignal(w, "interactiveMoveResizeFinished", function () { onDragEnd(w); });
    connectSignal(w, "frameGeometryChanged", function () {
        if (busy || !st.group || st.drag || w.move || w.resize) return;
        scheduleAreaCheck();
    });
    connectSignal(w, "outputChanged", function () { onContextChanged(w); });
    connectSignal(w, "desktopsChanged", function () { onContextChanged(w); });
    connectSignal(w, "keepAboveChanged", function () { reevaluate(w); });
    connectSignal(w, "tileChanged", function () { onTileChanged(w); });
    connectSignal(w, "fullScreenChanged", function () {
        var s = stateOf(w);
        if (s && s.group && !w.fullScreen) layoutGroup(s.group);
    });
    return st;
}

// Window became (un)manageable, e.g. keep-above toggled.
function reevaluate(w) {
    var st = stateOf(w);
    if (!st || st.drag) return;
    var ok = isManageable(w);
    if (ok && !st.group) {
        var g = place(w);
        if (workspace.activeWindow === w || !g.ctx.shown || g.ctx.shown === g) showGroup(g, null);
        else layoutGroup(g);
    } else if (!ok && st.group) {
        var old = st.group, wasShown = old.ctx.shown === old;
        removeFromGroup(w);
        if (wasShown && old.windows.length) showGroup(old, null);
        else syncWatchTimer();
    }
}

// Window moved to another monitor / virtual desktop (not by dragging).
function moveToContext(w) {
    var st = stateOf(w);
    var old = st.group, wasShown = !!old && old.ctx.shown === old;
    removeFromGroup(w);
    if (old && wasShown && old.windows.length) showGroup(old, null);
    if (!isManageable(w)) { syncWatchTimer(); return; }
    var g = place(w);
    if (workspace.activeWindow === w || !g.ctx.shown || g.ctx.shown === g) showGroup(g, null);
    else { layoutGroup(g); syncWatchTimer(); }
}

function onContextChanged(w) {
    var st = stateOf(w);
    if (!st || st.drag) return;
    if (!st.group || !isManageable(w)) { reevaluate(w); return; }
    if (ctxKeyFor(w) !== st.group.ctx.key) moveToContext(w);
}

// ---------------------------------------------------------------- event handlers

function onWindowAdded(w) {
    if (!w) return;
    if (w.dock) {
        trackDock(w);
        scheduleAreaCheck();
        return;
    }
    if (!w.normalWindow) {
        if (isPanelRelated(w)) scheduleAreaCheck();
        return;
    }
    var st = track(w);
    if (st.group || !isManageable(w)) {
        if (isPanelRelated(w)) scheduleAreaCheck();
        return;   // may already be placed by onActivated
    }
    var g = place(w);
    if (workspace.activeWindow === w || !g.ctx.shown || g.ctx.shown === g) {
        showGroup(g, null);
    } else {
        // Opened without focus: size it now; the next activation in this context hides it.
        layoutGroup(g);
    }
}

function onWindowRemoved(w) {
    if (!w) return;
    var id = wid(w);
    if (docks[id]) {
        delete docks[id];
        log("dock -= " + caption(w));
        scheduleAreaCheck();
        return;
    }
    if (isPanelRelated(w)) scheduleAreaCheck();
    var st = winState[id];
    if (!st) return;
    var g = st.group, wasShown = !!g && g.ctx.shown === g;
    removeFromGroup(w);
    delete winState[id];
    if (!g || !wasShown) { syncWatchTimer(); return; }
    var focusNeeded = !workspace.activeWindow || workspace.activeWindow === w;
    if (g.windows.length) {
        showGroup(g, focusNeeded ? topWindow(g) : null);
    } else if (cfg.restoreOnClose && focusNeeded && g.ctx.mru.length) {
        var next = g.ctx.mru[0];
        showGroup(next, topWindow(next));
    }
    syncWatchTimer();
}

function onActivated(w) {
    if (!w || busy) return;
    var root = w, hops = 0;
    while (root.transient && root.transientFor && hops++ < 10) root = root.transientFor;
    var st = stateOf(root);
    if (!st || !st.group) {
        if (!root.normalWindow || !isManageable(root)) return;   // floating / special window
        place(root);                                            // brand new window (activated before windowAdded)
        st = stateOf(root);
    }
    var g = st.group;
    // Picking a hidden group-mate of a solo window (Alt+Tab / Overview) brings the whole group back.
    if (root === w && g.solo && g.solo !== root) g.solo = null;
    g.lastActive = root;
    showGroup(g, null);
}

function onMaximizedChanged(w) {
    var st = stateOf(w);
    if (!st || !st.group) return;
    var mode = (typeof w.maximizeMode === "number") ? w.maximizeMode : st.maxMode;
    var g = st.group;
    if (mode === 0) {
        if (st.ignoreRestore) {             // our own un-maximize completed; re-assert geometry
            st.ignoreRestore = false;
            layoutGroup(g);
        } else if (g.solo === w) {          // restored by someone else: back into the group
            g.solo = null;
            showGroup(g, null);
        }
        return;
    }
    // A maximize request: turn it into a solo toggle and keep the window un-maximized for KWin,
    // so the gaps survive and the next "maximize" toggles back.
    if (st.drag) st.drag.maximized = true;
    st.ignoreRestore = true;
    withBusy(function () { w.setMaximize(false, false); });
    if (g.windows.length > 1) g.solo = (g.solo === w) ? null : w;
    g.lastActive = w;
    showGroup(g, null);
}

function onMinimizedChanged(w) {
    if (busy || !w.minimized) return;
    var st = stateOf(w);
    if (!st || !st.group) return;
    var g = st.group;
    if (g.ctx.shown !== g) return;
    // User minimized a visible window: the whole group goes to the background.
    withBusy(function () { g.windows.forEach(function (x) { setMinimized(x, true); }); });
    g.ctx.shown = null;
    syncWatchTimer();
}

function onTileChanged(w) {
    var st = stateOf(w);
    if (busy || !st || st.drag || !st.group || !w.tile) return;
    layoutGroup(st.group);                  // KWin quick-tile (Meta+arrows) -> snap back into our layout
}

function onDragStart(w) {
    var st = stateOf(w);
    if (!st) return;
    var f = w.frameGeometry;
    st.drag = {
        kind: w.resize ? "resize" : (w.move ? "move" : "unknown"),
        start: { width: f.width, height: f.height },
        maximized: false,
        peek: null
    };
    var g = st.group;
    if (!g || st.drag.kind === "resize" || !cfg.dragPeek || g.windows.length !== 1) return;
    // Reveal the most recent other group that has room, as a merge target behind the dragged window.
    for (var i = 0; i < g.ctx.mru.length; i++) {
        var o = g.ctx.mru[i];
        if (o !== g && o.windows.length < cfg.maxWindows) { st.drag.peek = o; break; }
    }
    var peek = st.drag.peek;
    if (!peek) return;
    withBusy(function () { peek.windows.forEach(function (x) { setMinimized(x, false); }); });
    layoutGroup(peek, true);
}

function windowAt(p, exclude, groups) {
    for (var i = 0; i < groups.length; i++) {
        var g = groups[i];
        if (!g) continue;
        for (var j = 0; j < g.windows.length; j++) {
            var x = g.windows[j];
            if (x !== exclude && !x.minimized && rectContains(x.frameGeometry, p)) return { win: x, group: g, index: j };
        }
    }
    return null;
}

function inDetachZone(p, w) {
    if (!w || !w.output || !w.desktops || !w.desktops.length) return false;
    var area = workspace.clientArea(AREA_MAX, w.output, w.desktops[0]);
    if (!rectContains(area, p)) return true;                       // dropped over a reserving panel
    var s = w.output.geometry;
    var ds = liveDocks();
    for (var i = 0; i < ds.length; i++) {
        var d = ds[i];
        if (d.hidden || d.output !== w.output) continue;
        var fg = d.frameGeometry;
        if (fg && fg.width > 0 && fg.height > 0 &&
            (fg.width < s.width * 0.9 || fg.height < s.height * 0.9) &&
            rectContains(fg, p)) {
            return true;                                           // dropped over a visible non-reserving panel
        }
    }
    return cfg.detachZone > 0 && p.y >= s.y + s.height - cfg.detachZone;
}

function onDragEnd(w) {
    var st = stateOf(w);
    if (!st || !st.drag) return;
    var d = st.drag, peek = d.peek, merged = false;
    st.drag = null;
    try {
        var g = st.group;
        if (!g || !isManageable(w)) { reevaluate(w); return; }
        if (d.maximized || st.maxMode !== 0 || w.fullScreen) return;     // dropped on the top edge: solo toggle handles it
        if (ctxKeyFor(w) !== g.ctx.key) { moveToContext(w); return; }    // dragged to another monitor

        var f = w.frameGeometry;
        var resized = d.kind === "resize" ||
            (d.kind === "unknown" && (Math.abs(f.width - d.start.width) > 1 || Math.abs(f.height - d.start.height) > 1));
        if (resized) { applyResize(w, g); layoutGroup(g); return; }

        var p = workspace.cursorPos;
        var hit = windowAt(p, w, [g, peek]);
        if (hit && hit.group === g) {                                    // swap with a group-mate
            var a = g.windows.indexOf(w);
            g.windows[a] = hit.win;
            g.windows[hit.index] = w;
            layoutGroup(g);
            return;
        }
        if (hit && hit.group === peek) {                                 // merge into the revealed group
            var hf = hit.win.frameGeometry;
            var idx = hit.index + (p.x >= hf.x + hf.width / 2 ? 1 : 0);
            removeFromGroup(w);
            addToGroup(w, peek, idx);
            peek.lastActive = w;
            merged = true;
            showGroup(peek, w);
            return;
        }
        if (g.windows.length > 1 && inDetachZone(p, w)) { detach(w); return; }
        layoutGroup(g);                                                  // anything else: snap back
    } finally {
        if (peek && !merged && peek.ctx.shown !== peek) {
            withBusy(function () { peek.windows.forEach(function (x) { setMinimized(x, true); }); });
        }
        scheduleAreaCheck();
    }
}

// ---------------------------------------------------------------- shortcut actions

function activeManaged() {
    var w = workspace.activeWindow, hops = 0;
    while (w && w.transient && w.transientFor && hops++ < 10) w = w.transientFor;
    var st = stateOf(w);
    return (st && st.group) ? w : null;
}

function detach(w) {
    var st = stateOf(w), g = st && st.group;
    if (!g || g.windows.length < 2) return;
    removeFromGroup(w);
    var ng = newGroup(g.ctx);
    addToGroup(w, ng);
    ng.lastActive = w;
    showGroup(ng, w);
}

function mergeActive() {
    var w = activeManaged();
    if (!w) return;
    var g = stateOf(w).group, target = null;
    for (var i = 0; i < g.ctx.mru.length; i++) {
        var o = g.ctx.mru[i];
        if (o !== g && o.windows.length < cfg.maxWindows) { target = o; break; }
    }
    if (!target) { log("merge: no other group with room"); return; }
    removeFromGroup(w);
    addToGroup(w, target);
    target.lastActive = w;
    showGroup(target, w);
}

function rotateActive() {
    var w = activeManaged();
    if (!w) return;
    var g = stateOf(w).group, n = g.windows.length;
    if (n < 2) return;
    var i = g.windows.indexOf(w), j = (i + 1) % n;
    g.windows[i] = g.windows[j];
    g.windows[j] = w;
    layoutGroup(g);
}

function resetActive() {
    var w = activeManaged();
    if (!w) return;
    var g = stateOf(w).group;
    g.splitX = g.splitY = 0.5;
    showGroup(g, null);
}

function center(r) { return { x: r.x + r.width / 2, y: r.y + r.height / 2 }; }

// Swap the active window with the nearest group-mate in a direction (Hyprland "swapwindow").
function swapDirection(dir) {
    var w = activeManaged();
    if (!w) return;
    var g = stateOf(w).group;
    if (g.solo || g.windows.length < 2) return;
    var c = center(w.frameGeometry), best = null, bestScore = Infinity;
    g.windows.forEach(function (x) {
        if (x === w) return;
        var o = center(x.frameGeometry), dx = o.x - c.x, dy = o.y - c.y;
        var along = dir === "left" ? -dx : dir === "right" ? dx : dir === "up" ? -dy : dy;
        var across = (dir === "left" || dir === "right") ? Math.abs(dy) : Math.abs(dx);
        if (along <= 1) return;
        var score = along + across * 2;
        if (score < bestScore) { bestScore = score; best = x; }
    });
    if (!best) return;
    var i = g.windows.indexOf(w), j = g.windows.indexOf(best);
    g.windows[i] = best;
    g.windows[j] = w;
    layoutGroup(g);
}

// Move the dividers of the active group with the keyboard (Hyprland "resizeactive").
function nudgeSplit(dx, dy) {
    var w = activeManaged();
    if (!w) return;
    var g = stateOf(w).group, n = g.windows.length;
    if (g.solo || n < 2) return;
    if (dx) g.splitX = clamp(g.splitX + dx, 0.15, 0.85);
    if (dy && n >= 3) g.splitY = clamp(g.splitY + dy, 0.15, 0.85);
    layoutGroup(g);
}

// Pull the active window out of tiling as a centred, keep-above floating window, or put a
// floating window back into the layout (Hyprland "togglefloating").
function toggleFloating() {
    var w = workspace.activeWindow, hops = 0;
    while (w && w.transient && w.transientFor && hops++ < 10) w = w.transientFor;
    if (!w || !w.normalWindow) return;
    var st = track(w);
    if (st.group) {
        var R = innerRect(st.group);
        var r = st.floatRect;
        if (R && (!r || !rectContains(R, center(r)))) {
            var fw = Math.round(R.width * 0.6), fh = Math.round(R.height * 0.7);
            r = { x: Math.round(R.x + (R.width - fw) / 2), y: Math.round(R.y + (R.height - fh) / 2), width: fw, height: fh };
        }
        w.keepAbove = true;                 // keepAboveChanged -> reevaluate() takes it out of its group
        if (st.group) reevaluate(w);
        if (r) w.frameGeometry = r;
        workspace.activeWindow = w;
    } else if (w.keepAbove) {
        st.floatRect = rectCopy(w.frameGeometry);
        w.keepAbove = false;                // keepAboveChanged -> reevaluate() tiles it again
        if (!st.group) reevaluate(w);
        if (st.group) showGroup(st.group, w);
    }
}

function previousGroup() {
    var w = activeManaged(), ctx = null;
    if (w) ctx = stateOf(w).group.ctx;
    else if (workspace.activeScreen && workspace.currentDesktop)
        ctx = contexts[workspace.activeScreen.name + "|" + workspace.currentDesktop.id];
    if (!ctx) return;
    var target = null;
    for (var i = 0; i < ctx.mru.length; i++) if (ctx.mru[i] !== ctx.shown) { target = ctx.mru[i]; break; }
    if (target) showGroup(target, topWindow(target));
}

// ---------------------------------------------------------------- startup

function init() {
    loadConfig();
    areaCheckTimer = makeTimer(25, true, function () {
        areaCheckPending = false;
        checkContextAreas(false);
    });
    areaWatchTimer = makeTimer(200, false, function () {
        if (!hasShownGroup()) { syncWatchTimer(); return; }
        checkContextAreas(false);
    });

    var stack = workspace.stackingOrder;          // bottom -> top
    var perCtx = {}, order = [];
    for (var i = stack.length - 1; i >= 0; i--) {
        var w = stack[i];
        if (!w) continue;
        if (w.dock) { trackDock(w); continue; }
        if (!w.normalWindow) continue;
        track(w);
        if (!isManageable(w)) continue;
        var key = ctxKeyFor(w);
        if (!perCtx[key]) { perCtx[key] = { ctx: getCtx(w), list: [] }; order.push(key); }
        perCtx[key].list.push(w);
    }
    var active = activeManaged() || workspace.activeWindow;
    order.forEach(function (key) {
        var ctx = perCtx[key].ctx;
        // The topmost visible windows (up to the max) form the visible group; the rest become single groups.
        var first = newGroup(ctx);
        perCtx[key].list.forEach(function (w) {
            if (!w.minimized && first.windows.length < cfg.maxWindows) addToGroup(w, first);
            else addToGroup(w, newGroup(ctx));
        });
        if (first.windows.length === 0) removeItem(ctx.mru, first);
        var st = stateOf(active);
        var show = (st && st.group && st.group.ctx === ctx) ? st.group : (first.windows.length ? first : null);
        if (show) showGroup(show, null);
    });

    watchOutputs();
    syncWatchTimer();

    connectSignal(workspace, "windowAdded", onWindowAdded);
    connectSignal(workspace, "windowRemoved", onWindowRemoved);
    connectSignal(workspace, "windowActivated", onActivated);
    connectSignal(workspace, "screensChanged", function () { watchOutputs(); relayoutAll(); scheduleAreaCheck(); });
    connectSignal(workspace, "virtualScreenGeometryChanged", function () { relayoutAll(); scheduleAreaCheck(); });
    connectSignal(workspace, "virtualScreenSizeChanged", function () { relayoutAll(); scheduleAreaCheck(); });
    connectSignal(workspace, "desktopsChanged", scheduleAreaCheck);
    connectSignal(workspace, "currentDesktopChanged", function (prev, curr, out) {
        var did = curr ? curr.id : (workspace.currentDesktop ? workspace.currentDesktop.id : null);
        if (did) {
            Object.keys(contexts).forEach(function (k) {
                var ctx = contexts[k];
                if (!ctx.shown || !ctx.shown.windows.length) return;
                var ref = ctx.shown.solo || ctx.shown.windows[0];
                if (ref && ref.desktops && ref.desktops.length && ref.desktops[0].id === did && (!out || ref.output === out)) {
                    layoutGroup(ctx.shown);
                }
            });
        }
        scheduleAreaCheck();
    });
    if (typeof options !== "undefined") connectSignal(options, "configChanged", function () { loadConfig(); relayoutAll(); });

    registerShortcut("KuiprDetach", "Kuipr: Detach window into its own group", "Meta+Alt+D",
        function () { var w = activeManaged(); if (w) detach(w); });
    registerShortcut("KuiprMerge", "Kuipr: Merge window into previous group", "Meta+Alt+M", mergeActive);
    registerShortcut("KuiprRotate", "Kuipr: Move window to next position in group", "Meta+Alt+S", rotateActive);
    registerShortcut("KuiprReset", "Kuipr: Reset split sizes", "Meta+Alt+R", resetActive);
    registerShortcut("KuiprPrevious", "Kuipr: Switch to previous group", "Meta+Alt+Space", previousGroup);
    registerShortcut("KuiprFloat", "Kuipr: Toggle floating", "Meta+Alt+F", toggleFloating);
    // Focus by direction is built into KWin: "Switch to Window to the Left/Right/Above/Below" (Meta+Alt+Arrows).
    registerShortcut("KuiprSwapLeft", "Kuipr: Swap with window to the left", "Meta+Alt+Shift+Left", function () { swapDirection("left"); });
    registerShortcut("KuiprSwapRight", "Kuipr: Swap with window to the right", "Meta+Alt+Shift+Right", function () { swapDirection("right"); });
    registerShortcut("KuiprSwapUp", "Kuipr: Swap with window above", "Meta+Alt+Shift+Up", function () { swapDirection("up"); });
    registerShortcut("KuiprSwapDown", "Kuipr: Swap with window below", "Meta+Alt+Shift+Down", function () { swapDirection("down"); });
    registerShortcut("KuiprSplitLeft", "Kuipr: Move vertical divider left", "Meta+Ctrl+Alt+Left", function () { nudgeSplit(-0.05, 0); });
    registerShortcut("KuiprSplitRight", "Kuipr: Move vertical divider right", "Meta+Ctrl+Alt+Right", function () { nudgeSplit(0.05, 0); });
    registerShortcut("KuiprSplitUp", "Kuipr: Move horizontal divider up", "Meta+Ctrl+Alt+Up", function () { nudgeSplit(0, -0.05); });
    registerShortcut("KuiprSplitDown", "Kuipr: Move horizontal divider down", "Meta+Ctrl+Alt+Down", function () { nudgeSplit(0, 0.05); });

    log("started: gap=" + cfg.gap + " edge=" + cfg.edgeGap + " panel=" + cfg.panelGap + " max=" + cfg.maxWindows);
}

init();
