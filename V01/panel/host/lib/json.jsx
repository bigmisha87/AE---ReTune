// =====================================================================
// JSON fallback for old ExtendScript engines.
// Recent After Effects builds ship a native JSON object — this file does
// nothing there (the native one always wins). On an old AE without JSON,
// every panel call would die with "JSON is undefined" inside safe();
// this provides the two functions the ToolKit uses: stringify + parse.
// Based on the public-domain json2.js approach (validate, then eval).
// =====================================================================

if (typeof JSON === "undefined") {
    JSON = {};
}

if (typeof JSON.stringify !== "function") {
    JSON.stringify = (function () {
        var escMap = {
            "\b": "\\b", "\t": "\\t", "\n": "\\n", "\f": "\\f",
            "\r": "\\r", '"': '\\"', "\\": "\\\\"
        };
        function quote(s) {
            var out = '"', i, ch, code;
            for (i = 0; i < s.length; i++) {
                ch = s.charAt(i);
                if (escMap[ch]) { out += escMap[ch]; continue; }
                code = s.charCodeAt(i);
                if (code < 32) {
                    var hex = code.toString(16);
                    while (hex.length < 4) hex = "0" + hex;
                    out += "\\u" + hex;
                } else {
                    out += ch;
                }
            }
            return out + '"';
        }
        function str(v) {
            var t = typeof v, i, out, k, item, first;
            if (v === null || v === undefined) return "null";
            if (t === "number")  return isFinite(v) ? String(v) : "null";
            if (t === "boolean") return String(v);
            if (t === "string")  return quote(v);
            if (t === "object") {
                // array? (ES3-safe check)
                if (typeof v.length === "number" &&
                    Object.prototype.toString.call(v) === "[object Array]") {
                    out = "[";
                    for (i = 0; i < v.length; i++) {
                        if (i > 0) out += ",";
                        item = str(v[i]);
                        out += (item === undefined ? "null" : item);
                    }
                    return out + "]";
                }
                out = "{"; first = true;
                for (k in v) {
                    if (!Object.prototype.hasOwnProperty.call(v, k)) continue;
                    if (typeof v[k] === "function") continue;
                    item = str(v[k]);
                    if (item === undefined) continue;
                    if (!first) out += ",";
                    out += quote(k) + ":" + item;
                    first = false;
                }
                return out + "}";
            }
            return undefined;   // functions etc.
        }
        return function (value) { return str(value); };
    })();
}

if (typeof JSON.parse !== "function") {
    JSON.parse = function (text) {
        var t = String(text);
        // json2.js validation: reject anything that isn't pure JSON before
        // handing the string to eval.
        if (/^[\],:{}\s]*$/.test(
                t.replace(/\\(?:["\\\/bfnrt]|u[0-9a-fA-F]{4})/g, "@")
                 .replace(/"[^"\\\n\r]*"|true|false|null|-?\d+(?:\.\d*)?(?:[eE][+\-]?\d+)?/g, "]")
                 .replace(/(?:^|:|,)(?:\s*\[)+/g, ""))) {
            return eval("(" + t + ")");
        }
        throw new Error("JSON.parse: invalid JSON");
    };
}
