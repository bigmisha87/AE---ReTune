// ReTune feature — drives the reamix engine (warm_cache + calibration_harness)
// and the (target, variation) search that lands the requested duration.
(function () {
  if (!window.ReTune) {
    console.error("ReTune core not initialized; retune.js needs main.js first.");
    return;
  }
  const { evalJSX, log, busy, num } = window.ReTune;

  const fs   = require("fs");
  const path = require("path");
  const { spawn } = require("child_process");

  const csi     = window.ReTune.csi;
  const extRoot = csi.getSystemPath(SystemPath.EXTENSION);
  const ENGINE  = path.join(extRoot, "engine");
  const WORK    = path.join(extRoot, "work");

  // The engine ships as native binaries per platform, side by side in
  // engine/ (Windows keeps the .exe suffix, macOS has none).
  const IS_MAC = process.platform === "darwin";
  const EXE = {
    warm:    IS_MAC ? "warm_cache"          : "warm_cache.exe",
    harness: IS_MAC ? "calibration_harness" : "calibration_harness.exe"
  };

  // Production quality weights — must mirror
  // reamix-src/src/remix/Quality.h::kDefaultQualityWeights.
  const WEIGHTS = {
    waveform: 0.50, successor: 0.0, edge_splice: 0.0, context: 0.0,
    label: 0.0, bar_align: 0.02, section: 0.0, energy: 0.07,
    edge_energy: 0.04, centroid: 0.02, transient_continuity: 0.15,
    mfcc_continuity: 0.0, extra1: 0.0, sequential_continuity: 0.20,
    use_harmonic_mean: true
  };

  // How close to the request counts as done (seconds). The engine's own
  // Allow± is a separate, looser constraint inside the DP.
  const SEARCH_TOL = 1.5;
  const MAX_ROUNDS = 4;

  let elStatus, elTarget, elFitComp, elRun, elProgress, elProgressBar, elProgressLabel,
      elTone, elToneV, elEditLen, elEditLenV, elAllowPm, elAllowPmV, elMinSeg, elMinSegV;

  let lastStatus = null;

  // ---- engine process helpers -----------------------------------------

  function runExe(exe, args, onLine, timeoutMs) {
    return new Promise(function (resolve, reject) {
      const p = spawn(path.join(ENGINE, exe), args, { windowsHide: true });
      let out = "";
      const t = setTimeout(function () {
        try { p.kill(); } catch (e) {}
        reject(new Error(exe + " timed out"));
      }, timeoutMs || 600000);

      function feed(chunk) {
        out += chunk;
        if (!onLine) return;
        String(chunk).split(/\r?\n/).forEach(function (ln) {
          if (ln.trim()) onLine(ln.trim());
        });
      }
      p.stdout.on("data", feed);
      p.stderr.on("data", feed);
      p.on("error", function (e) { clearTimeout(t); reject(e); });
      p.on("close", function (code) {
        clearTimeout(t);
        if (code === 0) resolve(out);
        else reject(new Error(exe + " exited " + code + "\n" + out.slice(-600)));
      });
    });
  }

  // One-time (per source) beat/structure analysis into the engine's cache.
  async function warmCache(srcFile) {
    setProgress(5, "Analyzing music (first time per file)…");
    await runExe(EXE.warm, ["--audio", srcFile], function (ln) {
      const m = /^(\d+)%\s+(.*)$/.exec(ln.replace(/^\s+/, ""));
      if (m) setProgress(5 + parseInt(m[1], 10) * 0.45, m[2]);
    });
  }

  // Run a batch of remix attempts; returns [{id, splices, actualSec, wav}].
  async function runBatch(srcFile, specs) {
    if (!fs.existsSync(WORK)) fs.mkdirSync(WORK, { recursive: true });
    const rows = specs.map(function (s) {
      const row = {
        id: s.id, mode: "duration", weights: WEIGHTS,
        target_duration_sec: s.target, variation: s.variation || 0,
        allow_pm_seconds: s.allowPm, min_cut_beats: s.minSeg,
        edit_length_jump_scale: s.editScale, edit_length_slider: s.editSlider,
        harmonic_vs_timbre: s.tone,
        out_wav: path.join(WORK, s.id + ".wav").replace(/\\/g, "/"),
        out_csv: path.join(WORK, s.id + ".csv").replace(/\\/g, "/")
      };
      if (s.qualityFloor !== undefined) row.quality_floor = s.qualityFloor;
      return JSON.stringify(row);
    });
    const batchPath = path.join(WORK, "batch.jsonl");
    fs.writeFileSync(batchPath, rows.join("\n") + "\n");   // Node writes BOM-free utf8

    const results = [];
    // Loose about the separator glyphs — console encoding can mangle them.
    const re = /\[row \d+ (\S+) duration\] OK.*?(\d+) splices.*?([\d.]+)s remix/;
    await runExe(EXE.harness,
      ["--source", srcFile, "--batch", batchPath],
      function (ln) {
        const m = re.exec(ln);
        if (m) {
          results.push({
            id: m[1], splices: parseInt(m[2], 10), actualSec: parseFloat(m[3]),
            wav: path.join(WORK, m[1] + ".wav")
          });
        }
      });
    return results;
  }

  // ---- the search: land the requested duration ------------------------

  function mkSpec(id, target, variation, p, qualityFloor) {
    return {
      id: id, target: Math.max(3, Math.round(target * 10) / 10),
      variation: variation, allowPm: p.allowPm, minSeg: p.minSeg,
      editScale: p.editScale, editSlider: p.editSlider, tone: p.tone,
      qualityFloor: qualityFloor
    };
  }

  // A remix only counts as a real edit when it has at least one splice AND
  // its last stretch plays through to the track's actual ending — otherwise
  // it's just the beginning of the song cut off. Read that from the CSV.
  function readCutInfo(csvPath, actualSec, sourceDur) {
    let splices = 0, endsAtSource = actualSec;   // 0 splices → plays [0..actual]
    try {
      const lines = fs.readFileSync(csvPath, "utf8").trim().split(/\r?\n/).slice(1);
      splices = lines.length;
      if (splices > 0) {
        const last = lines[lines.length - 1].split(",");
        const toTime = parseFloat(last[4]);        // source time we jumped to
        const remixTime = parseFloat(last[5]);     // when that happened in the remix
        endsAtSource = toTime + (actualSec - remixTime);
      }
    } catch (e) {}
    return {
      splices: splices,
      realEdit: splices > 0 && endsAtSource >= sourceDur - 6
    };
  }

  async function searchDuration(srcFile, requested, sourceDur, p) {
    const seen = [];   // {target, variation, actualSec, wav, splices, realEdit}
    let runId = 0;

    // Real edits first; then closest duration; then fewer seams.
    function best() {
      let b = null;
      for (const r of seen) {
        if (!b) { b = r; continue; }
        if (r.realEdit !== b.realEdit) { if (r.realEdit) b = r; continue; }
        const dr = Math.abs(r.actualSec - requested), db = Math.abs(b.actualSec - requested);
        if (Math.abs(dr - db) > 0.5) { if (dr < db) b = r; continue; }
        if (r.splices < b.splices) b = r;
      }
      return b;
    }
    function done(b) {
      return b && b.realEdit && Math.abs(b.actualSec - requested) <= SEARCH_TOL;
    }

    // The engine overshoots aggressive targets, so probe low from the start.
    let candidates = [
      [requested, 0, undefined],
      [requested * 0.6, 0, undefined],
      [requested * 0.35, 0, 0.05]
    ];
    for (let round = 1; round <= MAX_ROUNDS; round++) {
      const specs = [], meta = [];
      for (const c of candidates) {
        const id = "r" + (++runId);
        specs.push(mkSpec(id, c[0], c[1], p, c[2]));
        meta.push({ id: id, target: c[0], variation: c[1], floor: c[2] });
      }
      setProgress(50 + round * 10,
        "Searching cut (round " + round + ", " + specs.length + " attempts)…");
      const results = await runBatch(srcFile, specs);
      for (const r of results) {
        const m = meta.find(function (x) { return x.id === r.id; });
        if (!m) continue;
        const info = readCutInfo(
          r.wav.replace(/\.wav$/, ".csv"), r.actualSec, sourceDur);
        seen.push({ target: m.target, variation: m.variation, floor: m.floor,
                    actualSec: r.actualSec, wav: r.wav,
                    splices: info.splices, realEdit: info.realEdit });
      }

      let b = best();
      if (done(b)) return b;
      if (!b) throw new Error("The engine produced no output — see the log.");

      // Next round: proportional correction anchored on the best REAL edit
      // if one exists, plus variations and a low-floor probe.
      const anchor = seen.filter(function (r) { return r.realEdit; })
                         .sort(function (a, c) {
                           return Math.abs(a.actualSec - requested) -
                                  Math.abs(c.actualSec - requested);
                         })[0] || b;
      const corrected = anchor.target * (requested / Math.max(1, anchor.actualSec));
      const tried = {};
      seen.forEach(function (r) {
        tried[r.target.toFixed(1) + ":" + r.variation + ":" + (r.floor || "")] = 1;
      });
      candidates = [];
      const wish = [
        [corrected, 0, anchor.floor], [corrected - 2, 0, anchor.floor],
        [corrected, 0, 0.05], [anchor.target, 1, anchor.floor],
        [anchor.target, 2, anchor.floor], [corrected, 1, anchor.floor],
        [corrected * 0.7, 0, 0.05], [anchor.target - 4, 0, anchor.floor]
      ];
      for (const w of wish) {
        const key = Math.max(3, Math.round(w[0] * 10) / 10).toFixed(1) +
                    ":" + w[1] + ":" + (w[2] || "");
        if (!tried[key] && candidates.length < 4) { candidates.push(w); tried[key] = 1; }
      }
      if (candidates.length === 0) break;
    }
    return best();
  }

  // ---- UI glue --------------------------------------------------------

  function setProgress(pct, label) {
    elProgress.classList.remove("hidden");
    elProgressBar.style.width = Math.min(100, Math.round(pct)) + "%";
    elProgressLabel.textContent = label || "";
  }
  function clearProgress() {
    elProgress.classList.add("hidden");
    elProgressBar.style.width = "0%";
    elProgressLabel.textContent = "";
  }

  async function refreshStatus() {
    let s;
    try { s = await evalJSX("rtStatus", []); }
    catch (e) { elStatus.textContent = "Couldn't read the comp: " + e.message; return; }
    lastStatus = s && s.ok ? s : null;
    if (!s || s.noComp) {
      elStatus.textContent = "Click your music layer in the comp's timeline.";
    } else if (s.noLayer) {
      elStatus.textContent = "Comp “" + s.comp + "” — select the music layer.";
    } else if (s.noFile) {
      elStatus.textContent = "“" + s.layer + "” has no source file on disk (is it a nested comp?). Select a music file layer.";
    } else {
      elStatus.textContent = "♪ " + s.layer + " · " + s.duration + "s → target below";
      if (elFitComp.checked) elTarget.value = Math.round(s.compDuration);
    }
  }

  function sliderParams() {
    const editLen = num(elEditLen, 100);
    return {
      tone:       num(elTone, 100) / 100,
      editSlider: Math.round(editLen),
      editScale:  Math.pow(2, (editLen - 50) / 50),   // 0.5 .. 2.0, 50 → 1.0
      allowPm:    num(elAllowPm, 15),
      minSeg:     Math.round(num(elMinSeg, 32))
    };
  }

  // Classic edit: the track's own intro crossfaded into its own finale,
  // assembled as layers inside a tidy precomp — exact duration, real ending,
  // no rendering. The fallback for music the remix engine can't restructure.
  async function runClassic(requested) {
    const tail = Math.min(12, Math.max(6, requested * 0.4));
    const intro = requested - tail;
    const xf = Math.min(2.5, intro * 0.3);
    setProgress(90, "Building classic edit in the comp…");
    const r = await evalJSX("rtClassic", [lastStatus.layerIndex, intro, tail, xf]);
    log("classic edit: first " + intro.toFixed(1) + "s + last " + tail.toFixed(1) +
        "s with a " + xf.toFixed(1) + "s crossfade → “" + r.name + "”" +
        (r.muted ? " · muted “" + r.muted + "”" : ""), "ok");
  }

  async function run() {
    await refreshStatus();
    if (!lastStatus) { log("select a music layer with a source file first", "error"); return; }
    const requested = num(elTarget, 30);
    if (requested < 3) { log("target too short", "error"); return; }
    if (requested >= lastStatus.duration) {
      log("target (" + requested + "s) is not shorter than the track (" +
          lastStatus.duration + "s)", "error");
      return;
    }

    const mode = document.getElementById("rtMode").value;
    const src = lastStatus.file;
    const t0 = Date.now();
    try {
      if (mode === "classic") {
        await runClassic(requested);
        return;
      }

      log("analyzing “" + path.basename(src) + "”…");
      await warmCache(src);

      log("searching for a " + requested + "s cut…");
      const found = await searchDuration(src, requested, lastStatus.duration, sliderParams());
      const miss = found ? Math.abs(found.actualSec - requested) : Infinity;
      const good = found && found.realEdit && miss <= SEARCH_TOL + 2;

      if (!good && mode === "auto") {
        log("this track doesn't restructure well (best remix: " +
            (found ? found.actualSec + "s, " + found.splices + " splices" +
                     (found.realEdit ? "" : ", no real ending") : "none") +
            ") — switching to classic edit", "muted");
        await runClassic(requested);
        return;
      }
      if (!found) throw new Error("No usable cut found for this track/target.");
      if (!good) {
        log("best available remix: " + found.actualSec + "s, " + found.splices +
            " splices" + (found.realEdit ? "" : " (does not reach the real ending)"),
            "muted");
      } else {
        log("remix: " + found.actualSec + "s, " + found.splices + " splices", "ok");
      }

      // Keep the delivered file next to the source so the AE project never
      // depends on the extension's scratch folder.
      setProgress(95, "Importing into the comp…");
      const outDir = path.join(path.dirname(src), "ReTune");
      if (!fs.existsSync(outDir)) fs.mkdirSync(outDir, { recursive: true });
      const base = path.basename(src).replace(/\.[^.]+$/, "");
      const dest = path.join(outDir,
        base + " - " + Math.round(found.actualSec) + "s ReTune.wav");
      fs.copyFileSync(found.wav, dest);

      const imp = await evalJSX("rtImport", [dest, lastStatus.layerIndex]);
      log("added “" + imp.name + "” to the comp" +
          (imp.muted ? " · muted “" + imp.muted + "”" : "") +
          " · " + ((Date.now() - t0) / 1000).toFixed(0) + "s total", "ok");
    } catch (e) {
      log(e.message, "error");
    } finally {
      clearProgress();
      refreshStatus();
    }
  }

  // ---- wiring ---------------------------------------------------------

  function pairSlider(range, out, fmt) {
    range.addEventListener("input", function () { out.textContent = fmt(this.value); });
    out.textContent = fmt(range.value);
  }

  function init() {
    elStatus        = document.getElementById("rtStatus");
    elTarget        = document.getElementById("rtTarget");
    elFitComp       = document.getElementById("rtFitComp");
    elRun           = document.getElementById("rtRun");
    elProgress      = document.getElementById("rtProgress");
    elProgressBar   = document.getElementById("rtProgressBar");
    elProgressLabel = document.getElementById("rtProgressLabel");
    elTone          = document.getElementById("rtTone");
    elToneV         = document.getElementById("rtToneV");
    elEditLen       = document.getElementById("rtEditLen");
    elEditLenV      = document.getElementById("rtEditLenV");
    elAllowPm       = document.getElementById("rtAllowPm");
    elAllowPmV      = document.getElementById("rtAllowPmV");
    elMinSeg        = document.getElementById("rtMinSeg");
    elMinSegV       = document.getElementById("rtMinSegV");
    if (!elRun) return;

    if (!fs.existsSync(path.join(ENGINE, EXE.harness))) {
      log("engine missing for this platform (" + process.platform +
          ") — expected " + EXE.harness + " in " + ENGINE +
          ". Remix mode is unavailable; Classic mode still works.", "error");
    }

    pairSlider(elTone, elToneV, function (v) {
      return v == 0 ? "Timbre" : (v == 100 ? "Harmonic" : v + "%");
    });
    pairSlider(elEditLen, elEditLenV, function (v) {
      return v == 50 ? "Default" : (v < 50 ? "Shorter" : "Longer");
    });
    pairSlider(elAllowPm, elAllowPmV, function (v) { return v + " s"; });
    pairSlider(elMinSeg, elMinSegV, function (v) { return v + " beats"; });

    elFitComp.addEventListener("change", refreshStatus);
    elRun.addEventListener("click", function () { busy(elRun, run); });

    // The selection changes while the panel sits idle — re-read it whenever
    // the user comes back to the panel.
    window.addEventListener("focus", refreshStatus);
    document.body.addEventListener("click", function (e) {
      if (!e.target.closest("button, input")) refreshStatus();
    });

    // Host script is still being evaluated at boot — wait for it.
    setTimeout(refreshStatus, 1500);
  }

  if (document.readyState === "loading") {
    document.addEventListener("DOMContentLoaded", init);
  } else {
    init();
  }
})();
