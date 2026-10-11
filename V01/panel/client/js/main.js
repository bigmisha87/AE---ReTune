// ReTune panel core — theme, logging, evalScript bridge. Follows the
// AE ToolKit main.js patterns, trimmed to what this single-tool panel needs.
(function () {
  const csi = new CSInterface();

  const APP_VERSION = "0.1.4";

  // ---- File logging (Node fs via --enable-nodejs --mixed-context) -----
  let fileLog = function () {};
  let logPath = "";
  try {
    const fs   = require("fs");
    const path = require("path");
    const extRoot = csi.getSystemPath(SystemPath.EXTENSION);
    const logDir  = path.join(extRoot, "logs");
    logPath = path.join(logDir, "session.log");
    if (!fs.existsSync(logDir)) fs.mkdirSync(logDir, { recursive: true });
    fs.appendFileSync(logPath,
      "\n=== panel boot " + new Date().toISOString() + " ===\n");
    fileLog = function (line) {
      try { fs.appendFileSync(logPath, line + "\n"); } catch (e) {}
    };
  } catch (e) {
    // Node not available — file logging disabled, UI log still works.
  }

  function log(msg, kind) {
    fileLog("[" + new Date().toISOString() + "] " +
            (kind || "info").padEnd(5) + " " + msg);
    const el = document.getElementById("log");
    if (!el) return;
    const line = document.createElement("div");
    line.className = "log-line" + (kind ? " " + kind : "");
    line.textContent = "[" + new Date().toLocaleTimeString() + "] " + msg;
    el.appendChild(line);
    el.scrollTop = el.scrollHeight;
  }

  window.addEventListener("error", function (e) {
    log("JS error: " + e.message + " (" + e.filename + ":" + e.lineno + ")", "error");
  });
  window.addEventListener("unhandledrejection", function (e) {
    const r = e.reason;
    log("unhandled: " + (r && r.message ? r.message : String(r)), "error");
  });

  // ---- evalScript Promise wrapper -------------------------------------
  function evalJSX(fnNameOrScript, args, opts) {
    opts = opts || {};
    const timeoutMs = opts.timeoutMs || 30000;
    const script = (args === undefined)
      ? fnNameOrScript
      : "safe(function(){ return " + fnNameOrScript +
        ".apply(null, " + JSON.stringify(args || []) + "); })";

    fileLog("[" + new Date().toISOString() + "] call  " +
            fnNameOrScript + "(" + JSON.stringify(args || []) + ")");

    return new Promise(function (resolve, reject) {
      const t = setTimeout(function () {
        reject(new Error("evalScript timeout after " + timeoutMs + "ms"));
      }, timeoutMs);

      csi.evalScript(script, function (raw) {
        clearTimeout(t);
        fileLog("[" + new Date().toISOString() + "] raw   " + raw);
        if (raw === "EvalScript error." || /^EvalScript_ErrMessage/.test(raw)) {
          return reject(new Error("ExtendScript: " + raw));
        }
        if (raw === "undefined" || raw === "") return resolve(undefined);
        try { resolve(JSON.parse(raw)); }
        catch (e) { resolve(raw); }
      });
    });
  }

  // Disable buttons while an async call runs.
  async function busy(btns, fn) {
    const list = (Array.isArray(btns) ? btns : [btns]).filter(Boolean);
    list.forEach(function (b) { b.disabled = true; });
    try { return await fn(); }
    finally { list.forEach(function (b) { b.disabled = false; }); }
  }

  function num(el, def) {
    if (!el) return def;
    const v = parseFloat(el.value);
    return isNaN(v) ? def : v;
  }

  // ---- Theme integration ----------------------------------------------
  function applyTheme() {
    const skin = csi.hostEnvironment.appSkinInfo;
    const bg = skin.panelBackgroundColor.color;
    const lum = 0.299 * bg.red + 0.587 * bg.green + 0.114 * bg.blue;
    const isLight = lum > 127;
    const root = document.documentElement;
    root.style.setProperty("--bg",
      "rgb(" + Math.round(bg.red) + "," + Math.round(bg.green) + "," + Math.round(bg.blue) + ")");
    root.style.setProperty("--fg", isLight ? "#1e1e1e" : "#f5f5f5");
    root.style.setProperty("--border", isLight ? "rgba(0,0,0,0.18)" : "rgba(255,255,255,0.1)");
    root.style.setProperty("--hover",  isLight ? "rgba(0,0,0,0.06)" : "rgba(255,255,255,0.06)");
    root.style.setProperty("--font-size", skin.baseFontSize + "px");
    root.style.setProperty("color-scheme", isLight ? "light" : "dark");
  }
  csi.addEventListener(CSInterface.THEME_COLOR_CHANGED_EVENT, applyTheme);

  // ---- Bootstrap host (loads host/index.jsx) --------------------------
  function loadHost() {
    const extRoot = csi.getSystemPath(SystemPath.EXTENSION);
    const hostPath = (extRoot + "/host/index.jsx").replace(/\\/g, "/");
    csi.evalScript(
      '$.evalFile("' + hostPath + '")',
      function (res) {
        if (res && /^EvalScript_ErrMessage/.test(res)) {
          log("host load failed: " + res, "error");
        } else {
          log("host loaded", "muted");
        }
      }
    );
  }

  function reloadPanel() {
    log("reloading panel…", "muted");
    try { window.location.reload(); }
    catch (e) { loadHost(); }
  }

  function wireHeader() {
    const btn = document.getElementById("btnRefresh");
    if (btn) btn.addEventListener("click", reloadPanel);
    const ver = document.getElementById("appVersion");
    if (ver) ver.textContent = "v" + APP_VERSION;

    const help = document.getElementById("helpView");
    const btnHelp  = document.getElementById("btnHelp");
    const btnClose = document.getElementById("btnHelpClose");
    if (btnHelp && help) {
      btnHelp.addEventListener("click", function () { help.classList.toggle("hidden"); });
    }
    if (btnClose && help) {
      btnClose.addEventListener("click", function () { help.classList.add("hidden"); });
    }
  }

  // ---- Boot -----------------------------------------------------------
  window.ReTune = {
    evalJSX:     evalJSX,
    log:         log,
    csi:         csi,
    busy:        busy,
    num:         num,
    reloadPanel: reloadPanel,
    logPath:     logPath
  };

  applyTheme();
  loadHost();
  wireHeader();
  log("panel ready" + (logPath ? "  (log → " + logPath + ")" : ""), "muted");
})();
