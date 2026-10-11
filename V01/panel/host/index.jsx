// =====================================================================
// ReTune — host-side ExtendScript entry point.
// Loaded once by the panel via $.evalFile on panel boot.
// =====================================================================

#include "./lib/json.jsx"

// Wrap any function call from the panel through `safe(...)` so the panel
// side can detect errors via the "EvalScript_ErrMessage|" prefix and
// JSON-parse successful results.
function safe(fn) {
    try {
        var v = fn();
        return v === undefined ? "undefined" : JSON.stringify(v);
    } catch (e) {
        return "EvalScript_ErrMessage|" + (e && e.message ? e.message : String(e));
    }
}

// Returns the comp the user is working in, or null. `activeItem` goes null
// whenever focus sits on another panel (including this extension), so fall
// back to the single comp that has selected layers.
function _activeComp() {
    var c = app.project.activeItem;
    if (c && c instanceof CompItem) return c;

    var proj = app.project, found = null;
    for (var i = 1; i <= proj.numItems; i++) {
        var it = proj.item(i);
        if (!(it instanceof CompItem)) continue;
        var sel = null;
        try { sel = it.selectedLayers; } catch (e) { sel = null; }
        if (sel && sel.length > 0) {
            if (found) return null;   // more than one candidate — can't guess safely
            found = it;
        }
    }
    return found;
}

function _requireComp() {
    var comp = _activeComp();
    if (!comp) throw new Error("No active composition — click in the comp's timeline (and select the music layer) first.");
    return comp;
}

// The selected layer that carries audio, or throw with a friendly message.
function _selectedAudioLayer(comp) {
    var sel = comp.selectedLayers || [];
    for (var i = 0; i < sel.length; i++) {
        var ha = false;
        try { ha = sel[i].hasAudio; } catch (e) {}
        if (ha) return sel[i];
    }
    throw new Error("Select the music / sound layer in the timeline first.");
}

// =====================================================================
// Functions exposed to the panel.
// =====================================================================

// Sanity check.
function hello() {
    return { app: app.appName, version: app.version };
}

// What the panel needs to run the engine: the selected layer's source
// file on disk plus timing context. Never throws for "no selection" —
// returns flags so the status line can stay calm.
function rtStatus() {
    var comp = _activeComp();
    if (!comp) return { ok: false, noComp: true };

    var sel = comp.selectedLayers || [];
    var layer = null;
    for (var i = 0; i < sel.length; i++) {
        var ha = false;
        try { ha = sel[i].hasAudio; } catch (e) {}
        if (ha) { layer = sel[i]; break; }
    }
    if (!layer) return { ok: false, comp: comp.name, noLayer: true };

    var src = null;
    try { src = layer.source; } catch (e1) {}
    var file = null;
    try { file = (src && src.file) ? src.file.fsName : null; } catch (e2) {}
    if (!file) return { ok: false, comp: comp.name, layer: layer.name, noFile: true };

    var dur = 0;
    try { dur = src.duration; } catch (e3) {}

    return {
        ok:        true,
        comp:      comp.name,
        layer:     layer.name,
        layerIndex: layer.index,
        file:      file,
        duration:  Math.round(dur * 10) / 10,
        compDuration: Math.round(comp.duration * 10) / 10
    };
}

// Classic edit: build a precomp holding the track's own intro and finale
// with an equal-power-ish crossfade between them — no rendering, both
// pieces are the untouched original. Used when the remix engine can't
// produce a real edit (non-repetitive / cinematic music).
//   introEnd — seconds of the original to keep from the start
//   tailLen  — seconds of the original ending to keep
//   xf       — crossfade length in seconds (overlap)
// Total duration = introEnd + tailLen (the xf overlaps inside it).
function rtClassic(origLayerIndex, introEnd, tailLen, xf) {
    var comp = _requireComp();
    if (origLayerIndex < 1 || origLayerIndex > comp.numLayers) {
        throw new Error("The original layer moved — click it again and retry.");
    }
    var orig = comp.layer(origLayerIndex);
    var src = orig.source;
    if (!src || !src.duration) throw new Error("The selected layer has no footage source.");

    var srcDur = src.duration;
    var total = introEnd + tailLen;
    if (total > srcDur) throw new Error("Requested length is longer than the track.");

    var res;
    app.beginUndoGroup("ReTune Classic Edit");
    try {
        var name = src.name.replace(/\.[^.]+$/, "") + " - " +
                   Math.round(total) + "s ReTune";
        var pre = app.project.items.addComp(
            name, comp.width, comp.height, comp.pixelAspect,
            Math.max(1, total), comp.frameRate);

        // Intro: source [0 .. introEnd] (its last xf seconds fade out).
        var L1 = pre.layers.add(src);
        L1.startTime = 0;
        L1.outPoint = introEnd;

        // Finale: source [srcDur - tailLen - xf .. srcDur], laid so it
        // starts fading in xf seconds before the intro ends.
        var tailSrcStart = srcDur - tailLen - xf;
        var L2 = pre.layers.add(src);
        L2.startTime = (introEnd - xf) - tailSrcStart;
        L2.inPoint = introEnd - xf;
        L2.outPoint = Math.min(pre.duration, L2.startTime + srcDur);

        // Crossfade on audio levels (dB). -48 is effectively silent.
        var SILENT = -48, t0 = introEnd - xf, t1 = introEnd;
        var a1 = L1.property("ADBE Audio Group").property("ADBE Audio Levels");
        a1.setValueAtTime(t0, [0, 0]);
        a1.setValueAtTime(t1, [SILENT, SILENT]);
        var a2 = L2.property("ADBE Audio Group").property("ADBE Audio Levels");
        a2.setValueAtTime(t0, [SILENT, SILENT]);
        a2.setValueAtTime(t1, [0, 0]);

        // Place the precomp in the working comp above the original, and
        // mute the original so the comp plays the short version.
        var layer = comp.layers.add(pre);
        layer.startTime = orig.startTime;
        try { layer.moveBefore(orig); } catch (e) {}
        try { orig.audioEnabled = false; } catch (e1) {}
        try { layer.label = 11; } catch (e2) {}

        res = { name: pre.name, muted: orig.name, total: total };
    } finally { app.endUndoGroup(); }
    return res;
}

// Import the rendered WAV and place it in the comp: same start time as the
// original layer, directly above it; the original's audio is muted so the
// comp immediately plays the shortened version.
function rtImport(path, origLayerIndex) {
    var comp = _requireComp();

    var f = new File(path);
    if (!f.exists) throw new Error("Rendered file not found: " + path);

    var res;
    app.beginUndoGroup("ReTune Import");
    try {
        var io = new ImportOptions(f);
        var footage = app.project.importFile(io);

        var orig = null;
        if (origLayerIndex >= 1 && origLayerIndex <= comp.numLayers) {
            orig = comp.layer(origLayerIndex);
        }

        var layer = comp.layers.add(footage);
        if (orig) {
            layer.startTime = orig.startTime;
            try { layer.moveBefore(orig); } catch (e) {}
            try { orig.audioEnabled = false; } catch (e1) {}
        }
        try { layer.label = 11; } catch (e2) {}

        res = {
            name: layer.name,
            muted: orig ? orig.name : null,
            start: layer.startTime
        };
    } finally { app.endUndoGroup(); }
    return res;
}
