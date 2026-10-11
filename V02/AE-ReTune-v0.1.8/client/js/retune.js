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
  const crypto = require("crypto");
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
      elTone, elToneV, elEditLen, elEditLenV, elAllowPm, elAllowPmV, elMinSeg, elMinSegV,
      elSuggest, elSuggestOut, elMarkKeep, elMarkDrop, elMarkerCount;

  let lastStatus = null;

  // ---- housekeeping + caches --------------------------------------------

  // work/ accumulates engine output (a wav+csv per attempt — a probe alone is
  // six of them). Nothing in it matters after the session, so sweep anything
  // older than a day at startup. The beats cache lives in localStorage, not
  // here, so it survives this.
  function sweepWork() {
    try {
      if (!fs.existsSync(WORK)) return;
      const dayAgo = Date.now() - 24 * 3600 * 1000;
      let n = 0, bytes = 0;
      for (const f of fs.readdirSync(WORK)) {
        const p = path.join(WORK, f);
        try {
          // lstat, never stat: work/ can hold a link that points into the
          // user's own music folder, and we must not follow one while deleting.
          const st = fs.lstatSync(p);
          if (st.mtimeMs >= dayAgo) continue;
          if (st.isSymbolicLink()) { dropScratch(p); n++; }
          else if (st.isFile())    { bytes += st.size; fs.unlinkSync(p); n++; }
        } catch (e) {}
      }
      if (n) log("cleaned " + n + " old work file(s), " +
                 (bytes / 1048576).toFixed(1) + "MB", "muted");
    } catch (e) {}
  }

  // The engine keeps its own on-disk analysis cache, but warm_cache still
  // costs a process launch + check. Once per session per file is enough.
  const warmedThisSession = {};
  async function ensureWarm(engineSrc) {
    if (warmedThisSession[engineSrc]) return;
    await warmCache(engineSrc);
    warmedThisSession[engineSrc] = true;
  }

  // BPM/beat-count cache across sessions, keyed by path+size+mtime so any
  // change to the file invalidates it. Only the two numbers the suggestions
  // need are stored — not the beat times array.
  function beatsCacheKey(srcPath) {
    try {
      const st = fs.statSync(srcPath);
      return "rt.beats." + srcPath + "|" + st.size + "|" + st.mtimeMs;
    } catch (e) { return null; }
  }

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

  // ---- ASCII-safe path for the native engine ---------------------------
  //
  // The engine binaries cannot open a file whose path contains non-ASCII
  // characters. Measured on macOS 26.5 and again on Windows 11, both with a
  // Hebrew path: ExtendScript holds correct Unicode, the evalScript bridge
  // delivers it intact (logged as \uXXXX escapes), Node has the right string
  // — and warm_cache still reports
  //     FAIL: Source file not found: .../WORK/××¢× ×××/...
  // echoing the path back as UTF-8 bytes read as Latin-1. The mangling happens
  // inside the engine's own argv handling, which we don't control.
  //
  // Rather than fight it, we never hand it such a path. What we hand it
  // instead has to differ per platform, because the engine is JUCE and JUCE
  // asks the two systems for a file's size in different ways:
  //
  //   macOS   — an ASCII-named symlink to the source works: stat() follows it
  //             and reports the real size.
  //   Windows — a file symlink does NOT work. The size read through the link
  //             comes back as 0 and the engine stops at
  //                 FAIL: Audio file has zero length or invalid sample rate
  //             even though the link is valid and every other program reads
  //             it fine. A directory junction has no such problem: what sits
  //             behind it is an ordinary file, so the size is the real one.
  //             It is nearly always the folders that carry the Hebrew, so we
  //             link the folder and read the file through it — still without
  //             copying a byte. Only when the file's own name is non-ASCII,
  //             or the junction is refused, do we fall back to a real copy.
  //
  // Every scratch name carries a hash of the source, so two different tracks
  // can never share one scratch path. The engine caches its analysis by path,
  // and a shared name would let one track be remixed on another's beat map.
  //
  // Everything else — reading, writing the result, importing back into AE —
  // stays on the original path, because Node and ExtendScript both handle
  // Unicode correctly.
  const IS_ASCII = /^[\x00-\x7F]*$/;

  function hash16(s) {
    return crypto.createHash("sha256").update(s).digest("hex").slice(0, 16);
  }

  // Remove one scratch entry without ever following it into the user's own
  // folders: unlink covers files and links (Node drops a Windows junction this
  // way too, leaving the target alone), rmdir is the non-recursive backstop.
  function dropScratch(p) {
    try { fs.unlinkSync(p); return; } catch (e) {}
    try { fs.rmdirSync(p); } catch (e) {}
  }

  function engineSafePath(src) {
    if (IS_ASCII.test(src)) return src;                  // already safe

    if (!fs.existsSync(WORK)) fs.mkdirSync(WORK, { recursive: true });
    const base = path.basename(src);

    // Windows, non-ASCII folders but an ASCII filename: link the folder.
    if (!IS_MAC && IS_ASCII.test(base)) {
      const jdir = path.join(WORK, "srcdir-" + hash16(path.dirname(src)));
      const viaJ = path.join(jdir, base);
      if (!fs.existsSync(viaJ)) {
        dropScratch(jdir);
        try { fs.symlinkSync(path.dirname(src), jdir, "junction"); } catch (e) {}
      }
      if (fs.existsSync(viaJ)) {
        log("non-ASCII path detected — engine will read it through an ASCII folder link", "muted");
        return viaJ;
      }
      // the folder link did not take — leave it be and fall through to a copy
    }

    // A copy is a snapshot, so its name has to change when the file does —
    // otherwise the engine reuses a stale one sitting under the same name.
    let statKey = "";
    try { const st = fs.statSync(src); statKey = st.size + "|" + st.mtimeMs; } catch (e) {}
    const ext  = (path.extname(src) || ".wav").replace(/[^.\w]/g, "");
    const link = path.join(WORK, "source-" + hash16(src + "|" + statKey) + ext);

    if (IS_MAC) {
      if (fs.existsSync(link)) return link;
      dropScratch(link);
      try {
        fs.symlinkSync(src, link);
        log("non-ASCII path detected — engine will read it via an ASCII symlink", "muted");
        return link;
      } catch (e) {}
    }

    if (!fs.existsSync(link)) {
      dropScratch(link);
      fs.copyFileSync(src, link);
    }
    log("non-ASCII path detected — copied to an ASCII scratch file for the engine", "muted");
    return link;
  }

  // The native cache is keyed by path, not file contents. A constant scratch
  // filename would therefore let an analysis made for one marker layout be
  // reused after the markers changed (especially when the removed duration is
  // unchanged). Give each source + marker plan its own stable scratch path.
  function markedSourcePath(src, blocks) {
    let statKey = "";
    try {
      const st = fs.statSync(src);
      statKey = st.size + "|" + st.mtimeMs;
    } catch (e) {}
    const key = crypto.createHash("sha256")
      .update(src + "|" + statKey + "|" + JSON.stringify(blocks))
      .digest("hex").slice(0, 16);
    return path.join(WORK, "marker-source-" + key + ".wav");
  }

  // Minimal RIFF/WAVE reader. Walks the chunk list rather than assuming fixed
  // offsets, because real-world files carry LIST/fact/bext chunks before data.
  function wavParse(buf) {
    if (buf.length < 12 || buf.toString("ascii", 0, 4) !== "RIFF" ||
        buf.toString("ascii", 8, 12) !== "WAVE") {
      throw new Error("not a RIFF/WAVE file");
    }
    let fmt = null, dataOff = -1, dataLen = 0;
    let p = 12;
    while (p + 8 <= buf.length) {
      const id   = buf.toString("ascii", p, p + 4);
      const size = buf.readUInt32LE(p + 4);
      const body = p + 8;
      if (id === "fmt ") {
        let audioFormat = buf.readUInt16LE(body);
        const numChannels   = buf.readUInt16LE(body + 2);
        const sampleRate    = buf.readUInt32LE(body + 4);
        const blockAlign    = buf.readUInt16LE(body + 12);
        const bitsPerSample = buf.readUInt16LE(body + 14);
        // WAVE_FORMAT_EXTENSIBLE stores the real format in the SubFormat GUID.
        if (audioFormat === 0xFFFE && size >= 40) audioFormat = buf.readUInt16LE(body + 24);
        fmt = { audioFormat, numChannels, sampleRate, blockAlign, bitsPerSample };
      } else if (id === "data") {
        dataOff = body;
        dataLen = Math.min(size, buf.length - body);
      }
      p = body + size + (size % 2);          // chunks are word-aligned
    }
    if (!fmt)        throw new Error("no fmt chunk");
    if (dataOff < 0) throw new Error("no data chunk");
    if (fmt.audioFormat !== 1 && fmt.audioFormat !== 3) {
      throw new Error("compressed audio (format " + fmt.audioFormat + ")");
    }
    if ([16, 24, 32].indexOf(fmt.bitsPerSample) === -1) {
      throw new Error(fmt.bitsPerSample + "-bit samples");
    }
    const bytesPerSample = fmt.bitsPerSample / 8;
    const frameSize = bytesPerSample * fmt.numChannels;
    return {
      fmt: fmt,
      dataOff: dataOff,
      frameSize: frameSize,
      bytesPerSample: bytesPerSample,
      frames: Math.floor(dataLen / frameSize)
    };
  }

  // Read/write one sample as a float in -1..1, so the crossfade maths is the
  // same regardless of the file's bit depth.
  function sampleRead(buf, off, bits, isFloat) {
    if (isFloat) return buf.readFloatLE(off);
    if (bits === 16) return buf.readInt16LE(off) / 32768;
    if (bits === 24) {
      const v = buf[off] | (buf[off + 1] << 8) | (buf[off + 2] << 16);
      return ((v & 0x800000) ? v - 0x1000000 : v) / 8388608;
    }
    return buf.readInt32LE(off) / 2147483648;
  }
  function sampleWrite(buf, off, v, bits, isFloat) {
    if (isFloat) { buf.writeFloatLE(v, off); return; }
    if (v >  1) v =  1;
    if (v < -1) v = -1;
    if (bits === 16) { buf.writeInt16LE(Math.round(v * 32767), off); return; }
    if (bits === 24) {
      let i = Math.round(v * 8388607);
      if (i < 0) i += 0x1000000;
      buf[off] = i & 0xFF; buf[off + 1] = (i >> 8) & 0xFF; buf[off + 2] = (i >> 16) & 0xFF;
      return;
    }
    buf.writeInt32LE(Math.round(v * 2147483647), off);
  }

  // Marker edits are an instruction, not a search problem: remove the DROP
  // ranges and join the pieces that remain. For WAV sources we do it directly
  // so the result is deterministic and does not depend on Block Assembly finding
  // a musical transition. A tiny equal-power crossfade avoids hard clicks.
  function renderMarkedWav(srcPath, blocks, xfSec, outPath) {
    const buf = fs.readFileSync(srcPath);
    const w = wavParse(buf);
    const { numChannels, sampleRate, bitsPerSample } = w.fmt;
    const isFloat = w.fmt.audioFormat === 3;
    const bps = w.bytesPerSample;
    const srcAt = function (frame, ch) { return w.dataOff + frame * w.frameSize + ch * bps; };

    const pieces = blocks.map(function (b) {
      const start = Math.max(0, Math.min(w.frames, Math.round(b.s * sampleRate)));
      const end = Math.max(0, Math.min(w.frames, Math.round(b.e * sampleRate)));
      return { start: start, end: end, len: end - start };
    }).filter(function (p) { return p.len > 0; });
    if (!pieces.length) throw new Error("empty marker edit");

    const maxXf = Math.max(0, Math.round((xfSec || 0) * sampleRate));
    const overlaps = [];
    let nOut = pieces[0].len;
    for (let i = 1; i < pieces.length; i++) {
      const ov = Math.min(maxXf, pieces[i - 1].len, pieces[i].len, Math.max(0, nOut));
      overlaps.push(ov);
      nOut += pieces[i].len - ov;
    }
    if (nOut <= 0) throw new Error("empty marker edit");

    const out = Buffer.alloc(44 + nOut * w.frameSize);
    out.write("RIFF", 0, "ascii");
    out.writeUInt32LE(36 + nOut * w.frameSize, 4);
    out.write("WAVE", 8, "ascii");
    out.write("fmt ", 12, "ascii");
    out.writeUInt32LE(16, 16);
    out.writeUInt16LE(isFloat ? 3 : 1, 20);
    out.writeUInt16LE(numChannels, 22);
    out.writeUInt32LE(sampleRate, 24);
    out.writeUInt32LE(sampleRate * w.frameSize, 28);
    out.writeUInt16LE(w.frameSize, 32);
    out.writeUInt16LE(bitsPerSample, 34);
    out.write("data", 36, "ascii");
    out.writeUInt32LE(nOut * w.frameSize, 40);

    const dstAt = function (frame, ch) { return 44 + frame * w.frameSize + ch * bps; };
    function copyFrame(srcFrame, dstFrame) {
      for (let c = 0; c < numChannels; c++) {
        sampleWrite(out, dstAt(dstFrame, c),
                    sampleRead(buf, srcAt(srcFrame, c), bitsPerSample, isFloat),
                    bitsPerSample, isFloat);
      }
    }

    let written = 0;
    for (let f = 0; f < pieces[0].len; f++) copyFrame(pieces[0].start + f, written++);

    const spliceTimes = [];
    for (let i = 1; i < pieces.length; i++) {
      const p = pieces[i];
      const ov = overlaps[i - 1];
      const spliceAt = written - ov;
      spliceTimes.push(Math.round((spliceAt / sampleRate) * 100) / 100);

      for (let f = 0; f < ov; f++) {
        const t = ov > 1 ? f / (ov - 1) : 1;
        const gA = Math.cos(t * Math.PI / 2);
        const gB = Math.sin(t * Math.PI / 2);
        for (let c = 0; c < numChannels; c++) {
          const a = sampleRead(out, dstAt(spliceAt + f, c), bitsPerSample, isFloat);
          const b = sampleRead(buf, srcAt(p.start + f, c), bitsPerSample, isFloat);
          sampleWrite(out, dstAt(spliceAt + f, c), a * gA + b * gB,
                      bitsPerSample, isFloat);
        }
      }
      written = spliceAt + ov;
      for (let f = ov; f < p.len; f++) copyFrame(p.start + f, written++);
    }

    fs.writeFileSync(outPath, out);
    return {
      seconds: nOut / sampleRate,
      splices: pieces.length - 1,
      spliceTimes: spliceTimes,
      crossfadeSec: maxXf / sampleRate
    };
  }

  // Compressed sources (MP3/AAC) cannot be sample-copied like PCM WAV. CEP's
  // Chromium host already has an audio decoder, so use it to produce the same
  // deterministic marker edit instead of handing the boundaries to the remix
  // engine, which is allowed to move or reject them.
  function decodeAudioFile(srcPath) {
    const AudioCtx = window.AudioContext || window.webkitAudioContext;
    if (!AudioCtx) return Promise.reject(new Error("audio decoder unavailable"));
    const ctx = new AudioCtx();
    const bytes = fs.readFileSync(srcPath);
    const data = bytes.buffer.slice(bytes.byteOffset, bytes.byteOffset + bytes.byteLength);
    return new Promise(function (resolve, reject) {
      let settled = false;
      function done(buffer) {
        if (settled) return;
        settled = true;
        try { if (ctx.close) ctx.close(); } catch (e) {}
        resolve(buffer);
      }
      function fail(err) {
        if (settled) return;
        settled = true;
        try { if (ctx.close) ctx.close(); } catch (e) {}
        reject(new Error("couldn't decode compressed audio" +
          (err && err.message ? ": " + err.message : "")));
      }
      try {
        const p = ctx.decodeAudioData(data, done, fail);
        if (p && typeof p.then === "function") p.then(done, fail);
      } catch (e) { fail(e); }
    });
  }

  async function renderMarkedDecoded(srcPath, blocks, xfSec, outPath) {
    const audio = await decodeAudioFile(srcPath);
    const sampleRate = audio.sampleRate;
    const numChannels = audio.numberOfChannels;
    const pieces = blocks.map(function (b) {
      const start = Math.max(0, Math.min(audio.length, Math.round(b.s * sampleRate)));
      const end = Math.max(0, Math.min(audio.length, Math.round(b.e * sampleRate)));
      return { start: start, end: end, len: end - start };
    }).filter(function (p) { return p.len > 0; });
    if (!pieces.length) throw new Error("empty marker edit");

    const maxXf = Math.max(0, Math.round((xfSec || 0) * sampleRate));
    const overlaps = [];
    let nOut = pieces[0].len;
    for (let i = 1; i < pieces.length; i++) {
      const ov = Math.min(maxXf, pieces[i - 1].len, pieces[i].len, nOut);
      overlaps.push(ov);
      nOut += pieces[i].len - ov;
    }

    const frameSize = numChannels * 2;
    const out = Buffer.alloc(44 + nOut * frameSize);
    out.write("RIFF", 0, "ascii");
    out.writeUInt32LE(36 + nOut * frameSize, 4);
    out.write("WAVE", 8, "ascii");
    out.write("fmt ", 12, "ascii");
    out.writeUInt32LE(16, 16);
    out.writeUInt16LE(1, 20);
    out.writeUInt16LE(numChannels, 22);
    out.writeUInt32LE(sampleRate, 24);
    out.writeUInt32LE(sampleRate * frameSize, 28);
    out.writeUInt16LE(frameSize, 32);
    out.writeUInt16LE(16, 34);
    out.write("data", 36, "ascii");
    out.writeUInt32LE(nOut * frameSize, 40);

    const channels = [];
    for (let c = 0; c < numChannels; c++) channels.push(audio.getChannelData(c));
    function dstAt(frame, ch) { return 44 + frame * frameSize + ch * 2; }
    function writeSample(frame, ch, value) {
      value = Math.max(-1, Math.min(1, value));
      out.writeInt16LE(Math.round(value * (value < 0 ? 32768 : 32767)), dstAt(frame, ch));
    }
    function copyFrame(srcFrame, dstFrame) {
      for (let c = 0; c < numChannels; c++) writeSample(dstFrame, c, channels[c][srcFrame]);
    }

    let written = 0;
    for (let f = 0; f < pieces[0].len; f++) copyFrame(pieces[0].start + f, written++);
    const spliceTimes = [];
    for (let i = 1; i < pieces.length; i++) {
      const piece = pieces[i];
      const ov = overlaps[i - 1];
      const spliceAt = written - ov;
      spliceTimes.push(Math.round((spliceAt / sampleRate) * 100) / 100);
      for (let f = 0; f < ov; f++) {
        const t = ov > 1 ? f / (ov - 1) : 1;
        const gA = Math.cos(t * Math.PI / 2);
        const gB = Math.sin(t * Math.PI / 2);
        for (let c = 0; c < numChannels; c++) {
          const a = out.readInt16LE(dstAt(spliceAt + f, c)) / 32768;
          writeSample(spliceAt + f, c, a * gA + channels[c][piece.start + f] * gB);
        }
      }
      written = spliceAt + ov;
      for (let f = ov; f < piece.len; f++) copyFrame(piece.start + f, written++);
    }

    fs.writeFileSync(outPath, out);
    return { seconds: nOut / sampleRate, splices: pieces.length - 1,
             spliceTimes: spliceTimes, crossfadeSec: maxXf / sampleRate };
  }

  // ---- KEEP / DROP markers → engine blocks --------------------------------
  //
  // DROP ranges are removed from a temporary source before duration search, so
  // the engine can never select them. KEEP ranges are mapped into that filtered
  // source and later used to reject remix candidates that skip required audio.
  function buildBlocksFromMarkers(markers, sourceDur) {
    const drops = [], keeps = [];
    for (const m of markers) {
      const s = Math.max(0, m.start);
      const e = Math.min(sourceDur, m.start + Math.max(0.5, m.dur));
      if (e <= s) continue;
      (m.kind === "drop" ? drops : keeps).push([s, e]);
    }
    function merge(ranges) {
      ranges.sort(function (a, b) { return a[0] - b[0]; });
      const out = [];
      for (const range of ranges) {
        const last = out[out.length - 1];
        if (last && range[0] <= last[1]) last[1] = Math.max(last[1], range[1]);
        else out.push(range.slice());
      }
      return out;
    }
    const mergedDrops = merge(drops);
    const mergedKeeps = merge(keeps);
    const base = [[0, sourceDur]];

    // Subtract every DROP from every base range. This also handles partial
    // overlap by splitting a KEEP into two exact surviving pieces.
    const ranges = [];
    for (const b of base) {
      let cursor = b[0];
      for (const d of mergedDrops) {
        if (d[1] <= cursor || d[0] >= b[1]) continue;
        if (d[0] - cursor > 0.01) ranges.push([cursor, Math.min(d[0], b[1])]);
        cursor = Math.max(cursor, d[1]);
        if (cursor >= b[1]) break;
      }
      if (b[1] - cursor > 0.01) ranges.push([cursor, b[1]]);
    }

    // k is the engine's SegmentKind enum INT (Theme.h): 1 = Verse. A string
    // here silently parses as 0 via juce::var, which happens to be Intro —
    // wrong but non-obvious, so be explicit.
    const KIND_VERSE = 1;
    const blocks = ranges.map(function (r) { return { s: r[0], e: r[1], k: KIND_VERSE }; });

    if (blocks.length === 0) {
      throw new Error("the DROP markers cover the whole track");
    }
    const queue = blocks.map(function (_, i) { return i; });
    // Map original KEEP ranges into the filtered source timeline. Each removed
    // gap creates a 0.05s crossfade, matching the renderer below.
    const keepRanges = [];
    let outCursor = 0;
    for (let i = 0; i < blocks.length; i++) {
      const block = blocks[i];
      const overlap = i > 0 ? Math.min(0.05, block.e - block.s) : 0;
      const outStart = outCursor - overlap;
      for (const keep of mergedKeeps) {
        const s = Math.max(block.s, keep[0]);
        const e = Math.min(block.e, keep[1]);
        if (e - s > 0.01) keepRanges.push([
          outStart + (s - block.s), outStart + (e - block.s)
        ]);
      }
      outCursor = outStart + (block.e - block.s);
    }

    return { blocks: blocks, queue: queue, totalSec: outCursor,
             dropped: mergedDrops, keepRanges: merge(keepRanges),
             keepCount: mergedKeeps.length, plainTrim: blocks.length === 1 };
  }

  // ---- "Analyse & suggest" ---------------------------------------------
  //
  // The tuning sliders are meaningless unless you know the track's tempo, so
  // the engine is asked for it directly:
  //   calibration_harness --source <audio> --dump-beats <out.json>
  //     -> { "n_beats": 248, "bpm": 122.5, "beat_times": [...] }
  // and the values are derived from BPM + how hard the track is being
  // compressed. See suggestFromBeats() for the reasoning behind each one.
  async function dumpBeats(engineSrc, origSrc) {
    // Cached from a previous session? Skip both engine calls entirely.
    const key = beatsCacheKey(origSrc || engineSrc);
    if (key) {
      try {
        const hit = JSON.parse(localStorage.getItem(key) || "null");
        if (hit && hit.bpm) return hit;
      } catch (e) {}
    }

    if (!fs.existsSync(WORK)) fs.mkdirSync(WORK, { recursive: true });
    const outJson = path.join(WORK, "beats.json");
    try { fs.unlinkSync(outJson); } catch (e) {}

    // --dump-beats READS a cached analysis, it does not create one. Without
    // this the engine exits with "no cache entry — run warm_cache first" on
    // any track that hasn't already been through a full remix.
    setProgress(25, "Analysing the track…");
    await ensureWarm(engineSrc);

    setProgress(70, "Reading the tempo…");
    await runExe(EXE.harness, ["--source", engineSrc, "--dump-beats", outJson],
                 null, 300000);

    if (!fs.existsSync(outJson)) throw new Error("the analyser produced no beat data");
    const j = JSON.parse(fs.readFileSync(outJson, "utf8"));
    if (!j || !j.bpm) throw new Error("no tempo found in the beat data");

    if (key) {
      try { localStorage.setItem(key, JSON.stringify({ bpm: j.bpm, n_beats: j.n_beats })); }
      catch (e) {}
    }
    return j;
  }

  // Musical phrases come in powers of two. Pick the LONGEST phrase that still
  // lets several of them fit inside the requested duration — long segments
  // keep the music coherent, but if only one or two fit you get a plain cut
  // instead of a remix (which is exactly the bug the old defaults caused).
  // Returns the values plus a per-setting explanation, so the panel can show a
  // readable table instead of one long sentence.
  function suggestFromBeats(bpm, sourceDur, targetDur) {
    const secPerBeat = 60 / bpm;
    const rows = [];

    let minSeg = 0;
    for (const phrase of [16, 8, 4]) {
      if (phrase * secPerBeat <= targetDur / 4) { minSeg = phrase; break; }
    }
    if (minSeg === 0) {
      rows.push(["Min segment", "auto",
                 "even a 4-beat phrase is long for a " + Math.round(targetDur) +
                 "s target at this tempo — letting the engine decide"]);
    } else {
      rows.push(["Min segment", minSeg + " beats",
                 "~" + (minSeg * secPerBeat).toFixed(1) + "s per phrase, so about " +
                 Math.floor(targetDur / (minSeg * secPerBeat)) + " fit in " +
                 Math.round(targetDur) + "s"]);
    }

    const ratio = targetDur / sourceDur;
    let editLen = 50;
    if (ratio < 0.25) {
      editLen = 40;
      rows.push(["Edit length", "Shorter",
                 "keeping only " + Math.round(ratio * 100) +
                 "% of the original, so shorter pieces are needed"]);
    } else {
      rows.push(["Edit length", "Default",
                 "keeping " + Math.round(ratio * 100) +
                 "% of the original — no need to push either way"]);
    }

    const allowPm = Math.max(3, Math.min(15, Math.round(targetDur * 0.15)));
    rows.push(["Allow ±", allowPm + " s",
               "about 15% of the target; tighter than this and the engine may find nothing"]);

    rows.push(["Tone", "unchanged",
               "a taste setting — tempo can't decide it. Move it yourself if the joins sound off"]);

    return { minSeg: minSeg, editLen: editLen, allowPm: allowPm, rows: rows };
  }

  // ---- which durations this track can actually be cut to -----------------
  //
  // A target only works if the engine can land near it AND reach the track's
  // real ending. That depends entirely on where the track's phrases fall, so
  // the honest way to answer "can I get 40 seconds out of this?" is to ask the
  // engine. All the candidates go into ONE batch, so it costs a single run.
  const PROBE_DURATIONS = [10, 15, 20, 30, 45, 60];

  async function probeDurations(engineSrc, sourceDur, p) {
    const targets = PROBE_DURATIONS.filter(function (d) { return d < sourceDur - 2; });
    if (!targets.length) return [];

    const specs = [], meta = {};
    targets.forEach(function (d, i) {
      const id = "p" + i;
      specs.push(mkSpec(id, d, 0, p, undefined));
      meta[id] = d;
    });

    const results = await runBatch(engineSrc, specs);
    const out = [];
    for (const r of results) {
      const target = meta[r.id];
      if (target === undefined) continue;
      const info = readCutInfo(r.wav.replace(/\.wav$/, ".csv"), r.actualSec, sourceDur);
      const miss = Math.abs(r.actualSec - target);
      // "good" mirrors what run() accepts: lands close and reaches a real
      // ending. "close" is usable but drifts. Anything else is a no.
      const verdict = (info.realEdit && miss <= 2) ? "good"
                    : (info.realEdit && miss <= 5) ? "close"
                    : "poor";
      out.push({ target: target, actual: r.actualSec, splices: info.splices,
                 realEdit: info.realEdit, miss: miss, verdict: verdict });
    }
    out.sort(function (a, b) { return a.target - b.target; });
    return out;
  }

  async function suggest() {
    if (!lastStatus) { log("select a music layer with a source file first", "error"); return; }
    const src = lastStatus.fileEnc
      ? decodeURIComponent(lastStatus.fileEnc)
      : lastStatus.file;
    const targetDur = num(elTarget, 30);
    if (!(targetDur > 0)) { log("set a target duration first", "error"); return; }

    elSuggestOut.classList.add("hidden");
    setProgress(10, "Analysing the track…");
    try {
      const beats = await dumpBeats(engineSafePath(src));
      const s = suggestFromBeats(beats.bpm, lastStatus.duration, targetDur);

      elTone.value     = 0;          // taste, not tempo — left at the engine default
      elEditLen.value  = s.editLen;
      elAllowPm.value  = s.allowPm;
      elMinSeg.value   = s.minSeg;
      [elTone, elEditLen, elAllowPm, elMinSeg].forEach(function (el) {
        el.dispatchEvent(new Event("input"));
      });

      // Build a small table rather than one dense paragraph.
      elSuggestOut.textContent = "";

      const head = document.createElement("div");
      head.className = "suggest-head";
      head.textContent = Math.round(beats.bpm) + " BPM · " + beats.n_beats + " beats";
      elSuggestOut.appendChild(head);

      s.rows.forEach(function (r) {
        const row = document.createElement("div");
        row.className = "suggest-row";

        const k = document.createElement("span");
        k.className = "suggest-key";
        k.textContent = r[0];

        const v = document.createElement("span");
        v.className = "suggest-val";
        v.textContent = r[1];

        const w = document.createElement("span");
        w.className = "suggest-why";
        w.textContent = r[2];

        row.appendChild(k);
        row.appendChild(v);
        row.appendChild(w);
        elSuggestOut.appendChild(row);
      });

      // Which lengths this track can actually deliver.
      setProgress(80, "Testing which lengths this track can hit…");
      let probes = [];
      try {
        probes = await probeDurations(engineSafePath(src), lastStatus.duration, sliderParams());
      } catch (e) {
        log("couldn't test durations: " + e.message, "muted");
      }

      if (probes.length) {
        const lens = document.createElement("div");
        lens.className = "suggest-lens";
        const lt = document.createElement("div");
        lt.className = "suggest-lens-title";
        lt.textContent = "Lengths this track can do";
        lens.appendChild(lt);

        const strip = document.createElement("div");
        strip.className = "chips";
        probes.forEach(function (pr) {
          const chip = document.createElement("button");
          chip.className = "chip chip-" + pr.verdict;
          chip.textContent = pr.target + "s";
          chip.title =
            pr.verdict === "good"  ? "lands at " + pr.actual.toFixed(1) + "s with " + pr.splices + " splices — click to use"
          : pr.verdict === "close" ? "drifts to " + pr.actual.toFixed(1) + "s — click to use anyway"
          : (pr.realEdit ? "only reaches " + pr.actual.toFixed(1) + "s" : "can't reach the track's real ending");
          // Clicking a length just fills the target box.
          chip.addEventListener("click", function () {
            elTarget.value = pr.target;
            refreshStatus();
          });
          strip.appendChild(chip);
        });
        lens.appendChild(strip);

        const best = probes.filter(function (p) { return p.verdict === "good"; })
                           .map(function (p) { return p.target + "s"; });
        const note = document.createElement("div");
        note.className = "suggest-why";
        note.textContent = best.length
          ? "Green works cleanly. Amber lands off-target. Grey can't reach the song's ending."
          : "None of the standard lengths land cleanly on this track — amber ones are the closest.";
        lens.appendChild(note);
        elSuggestOut.appendChild(lens);
      }

      elSuggestOut.classList.remove("hidden");
      log("suggested settings for " + Math.round(beats.bpm) + " BPM" +
          (probes.length ? " · tested " + probes.length + " lengths" : ""), "ok");
    } catch (e) {
      log("couldn't analyse the track: " + e.message, "error");
    } finally {
      clearProgress();
    }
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
        id: s.id, mode: s.mode || "duration", weights: WEIGHTS,
        variation: s.variation || 0,
        allow_pm_seconds: s.allowPm, min_cut_beats: s.minSeg,
        edit_length_jump_scale: s.editScale, edit_length_slider: s.editSlider,
        harmonic_vs_timbre: s.tone,
        out_wav: path.join(WORK, s.id + ".wav").replace(/\\/g, "/"),
        out_csv: path.join(WORK, s.id + ".csv").replace(/\\/g, "/")
      };
      if (row.mode === "blocks") {
        // blocks mode: the output is the queued blocks in order; no target.
        row.user_blocks = s.blocks;
        row.user_blocks_queue = s.queue;
      } else {
        row.target_duration_sec = s.target;
      }
      if (s.qualityFloor !== undefined) row.quality_floor = s.qualityFloor;
      return JSON.stringify(row);
    });
    const batchPath = path.join(WORK, "batch.jsonl");
    fs.writeFileSync(batchPath, rows.join("\n") + "\n");   // Node writes BOM-free utf8

    const results = [];
    // Loose about the separator glyphs — console encoding can mangle them.
    const re = /\[row \d+ (\S+) (?:duration|blocks|region)\] OK.*?(\d+) splices.*?([\d.]+)s remix/;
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
  function readCutInfo(csvPath, actualSec, sourceDur, requiredRanges) {
    let splices = 0, endsAtSource = actualSec;   // 0 splices → plays [0..actual]
    const spliceTimes = [];                      // remix-time of each cut
    const playedRanges = [];
    try {
      const lines = fs.readFileSync(csvPath, "utf8").trim().split(/\r?\n/).slice(1);
      splices = lines.length;
      let sourceCursor = 0;
      let remixCursor = 0;
      for (const ln of lines) {
        const cols = ln.split(",");
        const fromTime = parseFloat(cols[3]);
        const toTime = parseFloat(cols[4]);
        const t = parseFloat(cols[5]);            // remix time of splice
        if (!isNaN(fromTime) && fromTime > sourceCursor)
          playedRanges.push([sourceCursor, fromTime]);
        if (!isNaN(toTime)) sourceCursor = toTime;
        if (!isNaN(t)) remixCursor = t;
        if (!isNaN(t)) spliceTimes.push(Math.round(t * 100) / 100);
      }
      if (splices > 0) {
        const last = lines[lines.length - 1].split(",");
        const toTime = parseFloat(last[4]);        // source time we jumped to
        const remixTime = parseFloat(last[5]);     // when that happened in the remix
        endsAtSource = toTime + (actualSec - remixTime);
      }
      playedRanges.push([sourceCursor, Math.min(sourceDur,
        sourceCursor + Math.max(0, actualSec - remixCursor))]);
    } catch (e) {}

    const required = requiredRanges || [];
    const keepsSatisfied = required.every(function (want) {
      let covered = 0;
      for (const got of playedRanges)
        covered += Math.max(0, Math.min(want[1], got[1]) - Math.max(want[0], got[0]));
      return covered >= Math.max(0, want[1] - want[0] - 0.15);
    });
    return {
      splices: splices,
      spliceTimes: spliceTimes,
      realEdit: splices > 0 && endsAtSource >= sourceDur - 6,
      keepsSatisfied: keepsSatisfied,
      playedRanges: playedRanges
    };
  }

  async function searchDuration(srcFile, requested, sourceDur, p, requiredRanges) {
    const seen = [];   // {target, variation, actualSec, wav, splices, realEdit}
    let runId = 0;

    // Required KEEP ranges first, then real edits, duration, and fewer seams.
    function best() {
      let b = null;
      for (const r of seen) {
        if (!b) { b = r; continue; }
        if (r.keepsSatisfied !== b.keepsSatisfied) {
          if (r.keepsSatisfied) b = r;
          continue;
        }
        if (r.realEdit !== b.realEdit) { if (r.realEdit) b = r; continue; }
        const dr = Math.abs(r.actualSec - requested), db = Math.abs(b.actualSec - requested);
        if (Math.abs(dr - db) > 0.5) { if (dr < db) b = r; continue; }
        if (r.splices < b.splices) b = r;
      }
      return b;
    }
    function done(b) {
      return b && b.keepsSatisfied && b.realEdit &&
             Math.abs(b.actualSec - requested) <= SEARCH_TOL;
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
          r.wav.replace(/\.wav$/, ".csv"), r.actualSec, sourceDur, requiredRanges);
        seen.push({ target: m.target, variation: m.variation, floor: m.floor,
                    actualSec: r.actualSec, wav: r.wav,
                    splices: info.splices, spliceTimes: info.spliceTimes,
                    realEdit: info.realEdit, keepsSatisfied: info.keepsSatisfied });
      }

      let b = best();
      if (done(b)) return b;
      if (!b) throw new Error("The engine produced no output — see the log.");

      // Next round: proportional correction anchored on the best REAL edit
      // if one exists, plus variations and a low-floor probe.
      const anchor = seen.filter(function (r) { return r.keepsSatisfied && r.realEdit; })
                         .sort(function (a, c) {
                           return Math.abs(a.actualSec - requested) -
                                  Math.abs(c.actualSec - requested);
                         })[0] || seen.filter(function (r) { return r.realEdit; })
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
    // Surface a marker-reading failure instead of letting it hide.
    if (s && s.markerError) log("marker read failed on the host: " + s.markerError, "error");
    if (s && s.fieldErrors) log("rtStatus field failures -> " + s.fieldErrors, "error");
    if (s && s.statusError) {
      log("rtStatus threw: " + s.statusError +
          (s.statusErrorLine >= 0 ? "  (host line " + s.statusErrorLine + ")" : ""), "error");
      elStatus.textContent = "Host error — see the log.";
      return;
    }
    if (s && s.ok && !window.__rtBuildLogged) {
      window.__rtBuildLogged = true;
      log("host build: " + (s.hostBuild || "OLD (no build stamp) — reinstall + restart AE"), "muted");
    }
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

    // Marker awareness: show the count, and make it explicit that markers are
    // constraints on the requested duration, not a replacement for it.
    const mk = (s && s.ok && s.markers) ? s.markers : [];
    const drops = mk.filter(function (m) { return m.kind === "drop"; }).length;
    const keeps = mk.length - drops;
    if (elMarkerCount) {
      elMarkerCount.textContent = mk.length ? (keeps + " keep · " + drops + " drop") : "";
    }
    if (elRun) {
      const target = Math.max(3, Math.round(num(elTarget, 30) * 10) / 10);
      elRun.textContent = mk.length
        ? "Create " + target + "s copy (respect markers)"
        : "Create Shortened Copy";
    }
  }

  // Fallbacks here must match the engine's neutral values, not the slider
  // maximums — see the comment above the Tuning block in index.html.
  function sliderParams() {
    const editLen = num(elEditLen, 50);
    return {
      tone:       num(elTone, 0) / 100,
      editSlider: Math.round(editLen),
      editScale:  Math.pow(2, (editLen - 50) / 50),   // 0.5 .. 2.0, 50 → 1.0
      allowPm:    num(elAllowPm, 5),
      minSeg:     Math.round(num(elMinSeg, 0))
    };
  }

  async function run() {
    await refreshStatus();
    if (!lastStatus) { log("select a music layer with a source file first", "error"); return; }

    // Markers present? They constrain which audio the duration search may use.
    const rtMarkers = (lastStatus.markers || []);
    if (rtMarkers.length) return runWithMarkers(rtMarkers);

    const requested = num(elTarget, 30);
    if (requested < 3) { log("target too short", "error"); return; }
    if (requested >= lastStatus.duration) {
      log("target (" + requested + "s) is not shorter than the track (" +
          lastStatus.duration + "s)", "error");
      return;
    }

    // Both forms cross the evalScript bridge intact; fileEnc is just the
    // paranoid one. See the note in host/index.jsx.
    const src = lastStatus.fileEnc
      ? decodeURIComponent(lastStatus.fileEnc)
      : lastStatus.file;
    const t0 = Date.now();
    try {
      log("analyzing “" + path.basename(src) + "”…");
      // The engine only ever sees an ASCII path; everything else uses `src`.
      const engineSrc = engineSafePath(src);
      await ensureWarm(engineSrc);

      log("searching for a " + requested + "s cut…");
      const found = await searchDuration(engineSrc, requested, lastStatus.duration, sliderParams());
      const miss = found ? Math.abs(found.actualSec - requested) : Infinity;
      const good = found && found.realEdit && miss <= SEARCH_TOL + 2;

      // If the remix is weak, say so and still deliver the best result rather
      // than quietly producing a different kind of edit.
      if (!found) throw new Error("No usable cut found for this track/target.");
      if (!good) {
        log("best available remix: " + found.actualSec + "s, " + found.splices +
            " splices" + (found.realEdit ? "" : " (does not reach the real ending)"),
            "muted");
      } else {
        log("remix: " + found.actualSec + "s, " + found.splices + " splices", "ok");
      }

      await deliver(src, found, t0);
    } catch (e) {
      log(e.message, "error");
    } finally {
      clearProgress();
      refreshStatus();
    }
  }

  // Copies the engine's wav next to the source, imports it as one layer, adds
  // a marker on every splice, and draws the waveform. Shared by every flow.
  async function deliver(src, found, t0) {
    setProgress(95, "Importing into the comp…");
    const outDir = path.join(path.dirname(src), "ReTune");
    if (!fs.existsSync(outDir)) fs.mkdirSync(outDir, { recursive: true });
    const base = path.basename(src).replace(/\.[^.]+$/, "");
    const dest = path.join(outDir,
      base + " - " + Math.round(found.actualSec) + "s ReTune.wav");
    fs.copyFileSync(found.wav, dest);

    // Encode on the way back too: dest sits next to the source, so it carries
    // the same non-ASCII folder names that the bridge would otherwise mangle.
    const imp = await evalJSX("rtImport",
      [encodeURIComponent(dest), lastStatus.layerIndex,
       JSON.stringify(found.spliceTimes || [])]);
    log("added “" + imp.name + "” to the comp" +
        (imp.spliceMarkers ? " · " + imp.spliceMarkers + " splice markers" : "") +
        (imp.muted ? " · muted “" + imp.muted + "”" : "") +
        (t0 ? " · " + ((Date.now() - t0) / 1000).toFixed(0) + "s total" : ""), "ok");
    try { drawWave(dest, found.spliceTimes || []); } catch (e) {}
    return imp;
  }

  // ---- markers flow: DROP regions removed, order preserved ----------------
  async function runWithMarkers(markers) {
    const src = lastStatus.fileEnc
      ? decodeURIComponent(lastStatus.fileEnc)
      : lastStatus.file;
    const t0 = Date.now();
    try {
      const plan = buildBlocksFromMarkers(markers, lastStatus.duration);
      const requested = num(elTarget, 30);
      if (requested < 3) throw new Error("target too short");
      const nDrop = markers.filter(function (m) { return m.kind === "drop"; }).length;
      const nKeep = markers.length - nDrop;
      log("markers: " + nDrop + " drop, " + nKeep + " keep · target " +
          requested + "s", "muted");

      // First render a filtered source with every DROP removed exactly. The
      // normal duration search then works from that file, so forbidden audio
      // is physically unavailable while the requested target stays in force.
      setProgress(20, "Removing red regions…");
      if (!fs.existsSync(WORK)) fs.mkdirSync(WORK, { recursive: true });
      const filtered = markedSourcePath(src, plan.blocks);
      let info;
      try {
        info = renderMarkedWav(src, plan.blocks, 0.05, filtered);
      } catch (wavErr) {
        setProgress(20, "Decoding compressed audio…");
        info = await renderMarkedDecoded(src, plan.blocks, 0.05, filtered);
      }
      if (requested >= info.seconds) {
        throw new Error("target (" + requested + "s) is not shorter than the " +
                        info.seconds.toFixed(1) + "s allowed by the markers");
      }
      if (plan.keepCount && !plan.keepRanges.length) {
        throw new Error("all KEEP regions are covered by DROP markers");
      }
      log("filtered source: " + info.seconds.toFixed(1) +
          "s · searching for a " + requested + "s remix", "muted");

      const engineSrc = engineSafePath(filtered);
      delete warmedThisSession[engineSrc];
      await ensureWarm(engineSrc);
      const found = await searchDuration(
        engineSrc, requested, info.seconds, sliderParams(), plan.keepRanges);
      if (!found) throw new Error("No usable cut found for this track/target.");
      if (plan.keepRanges.length && !found.keepsSatisfied) {
        throw new Error("No " + requested + "s remix could include every KEEP region. " +
                        "Shorten the green regions or increase the target.");
      }
      const miss = Math.abs(found.actualSec - requested);
      if (!found.realEdit || miss > SEARCH_TOL) {
        throw new Error("No remix close enough to " + requested +
                        "s could respect these markers. Nothing was imported.");
      }
      log("marker-constrained remix: " + found.actualSec.toFixed(1) +
          "s, " + found.splices + " splices", "ok");
      await deliver(src, found, t0);
    } catch (e) {
      log(e.message, "error");
    } finally {
      clearProgress();
      refreshStatus();
    }
  }

  // ---- waveform of the delivered file, with splice lines -------------------
  function drawWave(wavPath, spliceTimes) {
    const cv = document.getElementById("rtWave");
    if (!cv) return;
    const buf = fs.readFileSync(wavPath);
    const w = wavParse(buf);
    const isFloat = w.fmt.audioFormat === 3;
    const bits = w.fmt.bitsPerSample;
    const W = cv.width = cv.clientWidth * 2 || 560;   // 2x for retina
    const H = cv.height = 72;
    const ctx = cv.getContext("2d");
    ctx.clearRect(0, 0, W, H);

    // Peak per column, first channel only — plenty for an overview.
    const step = Math.max(1, Math.floor(w.frames / W));
    ctx.fillStyle = "rgba(245,245,245,0.55)";
    for (let x = 0; x < W; x++) {
      let peak = 0;
      const f0 = x * step;
      for (let f = f0; f < Math.min(f0 + step, w.frames); f += 16) {
        const v = Math.abs(sampleRead(buf, w.dataOff + f * w.frameSize, bits, isFloat));
        if (v > peak) peak = v;
      }
      const h = Math.max(1, peak * (H - 4));
      ctx.fillRect(x, (H - h) / 2, 1, h);
    }
    // Orange line at every splice.
    const durSec = w.frames / w.fmt.sampleRate;
    ctx.fillStyle = "#e8944a";
    for (const t of spliceTimes) {
      const x = Math.round(t / durSec * W);
      ctx.fillRect(x - 1, 0, 3, H);
    }
    cv.classList.remove("hidden");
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
    elSuggest       = document.getElementById("rtSuggest");
    elSuggestOut    = document.getElementById("rtSuggestOut");
    elMarkKeep      = document.getElementById("rtMarkKeep");
    elMarkDrop      = document.getElementById("rtMarkDrop");
    elMarkerCount   = document.getElementById("rtMarkerCount");
    if (!elRun) return;

    sweepWork();

    if (!fs.existsSync(path.join(ENGINE, EXE.harness))) {
      log("engine missing for this platform (" + process.platform +
          ") — expected " + EXE.harness + " in " + ENGINE +
          ". Audio processing is unavailable; reinstall the complete package.", "error");
    }

    pairSlider(elTone, elToneV, function (v) {
      return v == 0 ? "Timbre" : (v == 100 ? "Harmonic" : v + "%");
    });
    pairSlider(elEditLen, elEditLenV, function (v) {
      return v == 50 ? "Default" : (v < 50 ? "Shorter" : "Longer");
    });
    pairSlider(elAllowPm, elAllowPmV, function (v) { return v + " s"; });
    // 0 = let the engine choose (min_cut_beats 0, its own default). Anything
    // above that is a hard floor on segment length and drastically reduces the
    // number of splices it can make.
    pairSlider(elMinSeg, elMinSegV, function (v) {
      return v == 0 ? "auto" : v + " beats";
    });

    elFitComp.addEventListener("change", refreshStatus);
    elRun.addEventListener("click", function () { busy(elRun, run); });
    if (elSuggest) {
      elSuggest.addEventListener("click", function () {
        busy([elSuggest, elRun], suggest);
      });
    }
    // Marker buttons. Every failure path logs — a click must never be silent.
    async function addMarker(kind) {
      try {
        await refreshStatus();
        if (!lastStatus) { log("select the music layer first", "error"); return; }
        const r = await evalJSX("rtAddMarker", [lastStatus.layerIndex, kind]);
        if (!r || typeof r.at !== "number") {
          throw new Error("host returned " + JSON.stringify(r) +
            " — if this says EvalScript, restart After Effects so the updated host script loads");
        }
        log((kind === "keep" ? "KEEP" : "DROP") + " marker at " + r.at.toFixed(1) +
            "s — stretch it in the timeline to cover the region", "ok");
        refreshStatus();
      } catch (e) {
        log("marker failed: " + e.message, "error");
      }
    }
    if (elMarkKeep) elMarkKeep.addEventListener("click", function () {
      busy(elMarkKeep, function () { return addMarker("keep"); });
    });
    if (elMarkDrop) elMarkDrop.addEventListener("click", function () {
      busy(elMarkDrop, function () { return addMarker("drop"); });
    });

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
