# Building the ReTune engine on macOS

Everything in `panel/` is already cross-platform — the UI, the host script,
the installers, and the platform switch in `client/js/retune.js`. The only
missing pieces on a Mac are the two native engine binaries, which must be
compiled on the Mac itself.

Result of this document: `warm_cache` and `calibration_harness` (plus the
ONNX Runtime dylib) sitting in `panel/engine/` next to their `.exe`
counterparts. Both platforms can share one `panel/` folder — the filenames
don't collide, and `retune.js` picks by `process.platform`.

## 0. Prerequisites

```bash
xcode-select --install          # Xcode Command Line Tools
brew install cmake              # CMake 3.22+ (or cmake.org installer)
uname -m                        # arm64 = Apple Silicon, x86_64 = Intel
```

Note the `uname -m` answer — step 2 depends on it.

## 1. Get the engine source and apply our patch

Run this from the project folder (the one holding `panel/` and `patches/`):

```bash
git clone --recurse-submodules --depth 1 https://github.com/b451c/reamix.me.git reamix-src
cd reamix-src
git apply ../patches/calibration_harness-sliders.patch
```

The patch adds the four tuning-slider parameters to the harness's JSONL
schema. Without it the sliders in the panel do nothing.

## 2. Vendor the ONNX Runtime

**Apple Silicon (arm64):**

```bash
mkdir -p vendor/onnxruntime
curl -L https://github.com/microsoft/onnxruntime/releases/download/v1.24.4/onnxruntime-osx-arm64-1.24.4.tgz \
  | tar xz --strip-components=1 -C vendor/onnxruntime
```

**Intel (x86_64):**

```bash
mkdir -p vendor/onnxruntime
curl -L https://github.com/microsoft/onnxruntime/releases/download/v1.20.1/onnxruntime-osx-x86_64-1.20.1.tgz \
  | tar xz --strip-components=1 -C vendor/onnxruntime
```

Verify: `vendor/onnxruntime/include/onnxruntime_cxx_api.h` must exist, or
CMake silently skips both CLI targets (they are inside `if(ORT_FOUND)`).

## 3. Configure and build

Apple Silicon:

```bash
cmake -S . -B build -DCMAKE_BUILD_TYPE=Release -DREAMIX_BUILD_TESTS=OFF \
      -DCMAKE_OSX_ARCHITECTURES=arm64
cmake --build build -j
```

Intel: swap the last flag for
`-DCMAKE_OSX_ARCHITECTURES=x86_64 -DCMAKE_OSX_DEPLOYMENT_TARGET=10.15`.

Takes 10-25 minutes (JUCE dominates). Unix Makefiles is a single-config
generator, so the binaries land in `build/` directly — not `build/Release/`
as on Windows.

## 4. Fix the runtime library path — do not skip

`CMakeLists.txt` sets the CLI targets' `BUILD_RPATH` to the **absolute**
`vendor/onnxruntime/lib` path of this build tree. Copy the binaries anywhere
else and they fail to launch. Add `@loader_path` so they also look next to
themselves:

```bash
install_name_tool -add_rpath @loader_path build/warm_cache
install_name_tool -add_rpath @loader_path build/calibration_harness
```

## 5. Install into the panel

```bash
cd ..
cp reamix-src/build/warm_cache          panel/engine/
cp reamix-src/build/calibration_harness panel/engine/
cp reamix-src/vendor/onnxruntime/lib/libonnxruntime.*.dylib panel/engine/
chmod +x panel/engine/warm_cache panel/engine/calibration_harness
```

Copy the **versioned** dylib (`libonnxruntime.1.24.4.dylib`) — that is the
name baked into the binaries' load command. The unversioned
`libonnxruntime.dylib` in the tarball is a plain duplicate, not a symlink.

Smoke test — this should print a usage line, not a loader error:

```bash
panel/engine/calibration_harness
```

If it reports a missing library, step 4 was skipped or the unversioned dylib
was copied.

## 6. Install the panel

```bash
chmod +x panel/install-mac.command
panel/install-mac.command
```

(The executable bit is lost when the project travels from Windows, hence the
`chmod`.) The installer copies everything into
`~/Library/Application Support/Adobe/CEP/extensions/com.misha.retune`,
clears the download quarantine flag off the engine, enables unsigned
extensions, and installs the beat model if `model/` sits next to it.

Then restart After Effects and open **Window > Extensions > ReTune**.

## 7. The beat model

79MB, lives at `~/Library/Application Support/reamix/models/beat_this_final0.onnx`.
Either let the engine download it on the first analysis, or copy it from the
Windows machine (`%APPDATA%\reamix\models\`) — it is byte-identical and
platform-independent.

## Packaging a Mac release

Same shape as the Windows zip: `panel/` minus `logs/` and `work/`, plus a
`model/` folder holding the `.onnx` file.

```bash
rm -rf releases/stage && mkdir -p releases/stage/model
rsync -a --exclude logs --exclude work panel/ releases/stage/
cp ~/Library/Application\ Support/reamix/models/beat_this_final0.onnx releases/stage/model/
cd releases/stage && zip -r ../AE-ReTune-v0.1.4-mac.zip . && cd ../..
rm -rf releases/stage
```

Use `zip` rather than Finder's "Compress" so the executable bits survive.
