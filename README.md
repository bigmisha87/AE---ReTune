# AE - ReTune

After Effects panel that shortens a music track to any target duration with
seamless, beat-aware cuts — Premiere's Essential Sound "Remix", without
leaving After Effects.

## What's in this folder

```
panel/          the plugin itself (this is the product)
  CSXS/         CEP manifest — bundle com.misha.retune
  client/       UI: index.html, css/styles.css, js/main.js + js/retune.js
  host/         ExtendScript: rtStatus / rtClassic / rtImport
  engine/       native engine binaries (see "Engine" below)
  install-windows.bat / install-mac.command   (+ matching uninstallers)
patches/        our modification to the reamix engine source
releases/       packaged installer zips
```

`panel/work/` and `panel/logs/` are scratch — they regenerate on use and are
safe to delete.

## How it works

1. **rtStatus** (host) reports the selected audio layer and its source file.
2. **warm_cache** analyses the file once (beats, structure, transition costs)
   into the engine's own disk cache — ~15-20s per track, instant after that.
3. **calibration_harness** renders remix attempts from a JSONL batch
   (~1.3s each).
4. **retune.js** runs a `(target, variation, quality_floor)` search until an
   attempt lands within tolerance of the requested duration *and* qualifies as
   a real edit; then copies the winning WAV next to the source file and calls
   **rtImport** to place it above the original (original muted, one undo step).
5. If no real edit exists (non-repetitive / cinematic music), Auto mode falls
   back to **rtClassic** — intro + real ending of the untouched original with
   an audio-levels crossfade, assembled as layers in a precomp. No rendering.

### Why the duration search exists

The engine treats target duration as *soft*: a 30s request on a 105s track
can return 54s, and it happily returns 0-splice paths (literally the first N
seconds). `readCutInfo()` parses the per-splice CSV and only accepts a result
whose final stretch reaches the source ending (last `to_time` + remainder ≥
duration − 6s). The search probes low targets and `quality_floor` 0.05 from
round 1 because the engine overshoots aggressive targets.

### Slider mapping (panel → engine JSONL)

| Panel | Engine field | Default |
|---|---|---|
| Tone 0-100 | `harmonic_vs_timbre` 0-1 | 100 (Harmonic) |
| Edit length 0-100 | `edit_length_jump_scale` = 2^((v−50)/50) | 100 (Longer) |
| Allow ± | `allow_pm_seconds` | 15 s |
| Min segment | `min_cut_beats` | 32 beats |

Quality weights must mirror `kDefaultQualityWeights` in the engine's
`src/remix/Quality.h` (waveform .50, bar_align .02, energy .07,
edge_energy .04, centroid .02, transient_continuity .15,
sequential_continuity .20, use_harmonic_mean true).

## Engine

Built from [b451c/reamix.me](https://github.com/b451c/reamix.me) (MIT) —
ONNX beat detection (beat-this) + CBM structural segmentation + Viterbi
splice-path search + multi-band crossfade rendering.

`panel/engine/` holds the headless CLIs the author already ships, plus the
ONNX runtime. Windows binaries keep the `.exe` suffix; macOS binaries have
none, and `retune.js` picks by `process.platform`. Both sets can live side by
side in the same folder.

The 79MB beat model lives outside the panel — `%APPDATA%\reamix\models` on
Windows, `~/Library/Application Support/reamix/models` on macOS. The
installers place it; if absent, the engine downloads it on first analysis.

### Rebuilding the engine (Windows)

```
git clone --recurse-submodules --depth 1 https://github.com/b451c/reamix.me.git reamix-src
cd reamix-src && git apply ../patches/calibration_harness-sliders.patch
```

Then vendor ONNX Runtime 1.24.4 (win-x64) into `vendor/onnxruntime/`, and:

```
cmake -S . -B build -G "Visual Studio 16 2019" -A x64 -DREAMIX_BUILD_TESTS=OFF
cmake --build build --config Release -j 8
```

VS2019 + CMake ≥ 3.22 works despite the repo asking for MSVC 2022. Copy
`build/Release/{warm_cache,calibration_harness}.exe` + `onnxruntime.dll` into
`panel/engine/`.

The patch adds the four AuditionBar slider params to the harness's JSONL row
schema (they existed in `RemixPipeline::Input` but weren't parsed).

### Rebuilding the engine (macOS)

See **[MAC-BUILD.md](MAC-BUILD.md)** — same shape, plus two macOS-only traps:
the CLI targets bake an absolute `BUILD_RPATH` (needs an `install_name_tool
-add_rpath @loader_path` pass), and only the *versioned* `libonnxruntime`
dylib is loadable. Everything outside `panel/engine/` is already
cross-platform; `retune.js` picks the binary names off `process.platform`.

## Gotchas learned the hard way

- **JSONL must be BOM-free.** PowerShell's `Set-Content -Encoding utf8`
  writes a BOM and the harness rejects row 1. Use `[IO.File]::WriteAllLines`
  (Node's `fs.writeFileSync` is fine).
- **Region mode (BETA) is erratic** on non-repetitive music — non-monotone
  targets, frequent 0-splice passthrough. Duration mode + our search is the
  reliable path.
- Shell writes outside this folder are sandbox-virtualized and invisible to
  other apps — hence `install-*.bat/.command` rather than doing it directly.

## Licensing

Engine source is MIT. JUCE linkage makes *distributed binaries* AGPLv3 —
fine for personal use; revisit before any public release. Full credits and
terms: **[THIRD-PARTY.md](THIRD-PARTY.md)**.

Compiled binaries and packaged zips are intentionally not committed (see the
`.gitignore` for why) — rebuild them from the instructions above.
