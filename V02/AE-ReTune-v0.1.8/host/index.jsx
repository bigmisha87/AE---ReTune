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
        return v === undefined ? "undefined" : _rtStringify(v);
    } catch (e) {
        return "EvalScript_ErrMessage|" + (e && e.message ? e.message : String(e));
    }
}

// AE's native JSON.stringify can try to inspect host objects as Properties.
// Keep the evalScript bridge limited to the plain values this panel returns.
function _rtStringify(value) {
    function quote(s) {
        var out = '"', i, ch, code, hex;
        s = String(s);
        for (i = 0; i < s.length; i++) {
            ch = s.charAt(i);
            if (ch === '"') out += '\\"';
            else if (ch === "\\") out += "\\\\";
            else if (ch === "\b") out += "\\b";
            else if (ch === "\f") out += "\\f";
            else if (ch === "\n") out += "\\n";
            else if (ch === "\r") out += "\\r";
            else if (ch === "\t") out += "\\t";
            else {
                code = s.charCodeAt(i);
                if (code < 32) {
                    hex = code.toString(16);
                    while (hex.length < 4) hex = "0" + hex;
                    out += "\\u" + hex;
                } else out += ch;
            }
        }
        return out + '"';
    }

    function encode(v) {
        var t = typeof v, i, k, item, parts;
        if (v === null || v === undefined) return "null";
        if (t === "string") return quote(v);
        if (t === "number") return isFinite(v) ? String(v) : "null";
        if (t === "boolean") return v ? "true" : "false";
        if (t === "function") return undefined;
        if (v instanceof Array) {
            parts = [];
            for (i = 0; i < v.length; i++) {
                item = encode(v[i]);
                parts.push(item === undefined ? "null" : item);
            }
            return "[" + parts.join(",") + "]";
        }
        parts = [];
        for (k in v) {
            if (!v.hasOwnProperty(k) || typeof v[k] === "function") continue;
            item = encode(v[k]);
            if (item !== undefined) parts.push(quote(k) + ":" + item);
        }
        return "{" + parts.join(",") + "}";
    }

    return encode(value);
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
// Outer guard: whatever goes wrong inside, the panel gets a usable object with
// the reason attached rather than a dead "Couldn't read the comp".
function rtStatus() {
    try {
        return _rtStatusInner();
    } catch (err) {
        return { ok: false, hostBuild: "2026-08-21-markers-8",
                 statusError: (err && err.message) ? err.message : String(err),
                 statusErrorLine: (err && typeof err.line === "number") ? err.line : -1 };
    }
}

function _rtStatusInner() {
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

    var markers = _rtSafeMarkers(layer);
    return {
        ok: true,
        hostBuild: "2026-08-21-markers-8",
        comp: String(comp.name),
        layer: String(layer.name),
        layerIndex: Number(layer.index),
        file: String(file),
        fileEnc: encodeURIComponent(String(file)),
        duration: Math.round(Number(dur) * 10) / 10,
        compDuration: Math.round(Number(comp.duration) * 10) / 10,
        markers: markers || [],
        markerError: _rtMarkerErr ? String(_rtMarkerErr) : null
    };
}

// Kept for reference; the guarded builder above replaced it.
function _rtStatusOld(comp, layer, file, dur) {
    return {
        ok:        true,
        comp:      comp.name,
        layer:     layer.name,
        layerIndex: layer.index,
        file:      file,
        // Belt-and-braces ASCII copy of the same path.
        //
        // NOTE: the evalScript bridge was measured and it is NOT the problem —
        // `file` above crosses it correctly as \uXXXX escapes (verified in
        // logs/session.log on macOS 26.5 / AE 26.3 with a Hebrew path). The
        // real breakage is further down, inside the native engine, and is
        // handled in retune.js by feeding the engine an ASCII-only symlink.
        // fileEnc is kept because it costs nothing and removes any doubt about
        // this hop if a future host version does start mangling non-ASCII.
        fileEnc:   encodeURIComponent(file),
        duration:  Math.round(dur * 10) / 10,
        compDuration: Math.round(comp.duration * 10) / 10,
        // Markers must NEVER be able to break rtStatus — if reading them fails,
        // the panel still works and the reason is reported instead of a dead
        // "Couldn't read the comp".
        markers:   _rtSafeMarkers(layer),
        markerError: _rtMarkerErr
    };
}

var _rtMarkerErr = null;
function _rtSafeMarkers(layer) {
    _rtMarkerErr = null;
    try {
        return _rtReadMarkers(layer);
    } catch (e) {
        _rtMarkerErr = (e && e.message) ? e.message : String(e);
        return [];
    }
}

// ---- KEEP / DROP markers -------------------------------------------------
// The panel writes layer markers whose comment starts with "ReTune KEEP" or
// "ReTune DROP". Times are reported relative to the SOURCE (marker time minus
// layer startTime), because that is the timeline the engine cuts in.
function _rtReadMarkers(layer) {
    var out = [];
    var mp = layer.property("ADBE Marker");
    if (!mp) mp = layer.property("Marker");
    if (!mp) throw new Error("The selected layer has no marker property.");
    for (var i = 1; i <= mp.numKeys; i++) {
        var mv = mp.keyValue(i);
        var c = String(mv.comment || "");
        var kind = null;
        if (c.indexOf("ReTune KEEP") === 0) kind = "keep";
        else if (c.indexOf("ReTune DROP") === 0) kind = "drop";
        if (!kind) continue;
        var t = mp.keyTime(i) - layer.startTime;
        var d = 0;
        try { d = Number(mv.duration) || 0; } catch (e) {}
        out.push({ kind: kind, start: Math.round(t * 100) / 100,
                   dur: Math.round(d * 100) / 100 });
    }
    return out;
}

// Adds a KEEP or DROP marker on the selected music layer at the playhead.
// Duration defaults to 4s — stretch it in the timeline to cover the region.
function rtAddMarker(layerIndex, kind) {
    var comp = _requireComp();
    if (layerIndex < 1 || layerIndex > comp.numLayers) {
        throw new Error("The layer moved — click it again and retry.");
    }
    var layer = comp.layer(layerIndex);
    var t = comp.time;                       // playhead, comp time
    var isKeep = String(kind) === "keep";
    if (t < layer.inPoint || t >= layer.outPoint) {
        throw new Error("Move the playhead onto the selected music layer first.");
    }

    app.beginUndoGroup("ReTune " + (isKeep ? "Keep" : "Drop") + " Marker");
    try {
        var mv = new MarkerValue(isKeep ? "ReTune KEEP" : "ReTune DROP");
        mv.duration = Math.min(4, Math.max(0, layer.outPoint - t));
        // Colour is the whole point of the label: green = keep, red = drop.
        try { mv.label = isKeep ? 9 : 1; } catch (e) {}
        var markerProp = layer.property("ADBE Marker");
        if (!markerProp) markerProp = layer.property("Marker");
        if (!markerProp) throw new Error("The selected layer cannot hold markers.");
        markerProp.setValueAtTime(t, mv);
    } finally { app.endUndoGroup(); }

    return { ok: true, at: Math.round((t - layer.startTime) * 100) / 100 };
}

// Import the rendered WAV and place it in the comp: same start time as the
// original layer, directly above it; the original's audio is muted so the
// comp immediately plays the shortened version.
// `path` arrives percent-encoded from the panel — see the note in rtStatus.
// The rendered file lives next to the source, so its path carries the same
// non-ASCII folder names and would be mangled on the way in.
// `splicesJson` (optional) is a JSON array of times IN THE RENDERED FILE where
// the engine spliced; each becomes a marker on the new layer so the cuts are
// visible in the timeline and video edits can snap to them.
function rtImport(path, origLayerIndex, splicesJson) {
    var comp = _requireComp();

    try { path = decodeURIComponent(path); } catch (e) {}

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

        // Splice markers — one per engine cut, at the layer's local time.
        var nMarks = 0;
        if (splicesJson) {
            try {
                var times = JSON.parse(splicesJson);
                var mp = layer.property("Marker");
                for (var i = 0; i < times.length; i++) {
                    var mv = new MarkerValue("splice " + (i + 1));
                    try { mv.label = 11; } catch (e3) {}
                    mp.setValueAtTime(layer.startTime + times[i], mv);
                    nMarks++;
                }
            } catch (e4) {}
        }

        res = {
            name: layer.name,
            muted: orig ? orig.name : null,
            start: layer.startTime,
            spliceMarkers: nMarks
        };
    } finally { app.endUndoGroup(); }
    return res;
}
