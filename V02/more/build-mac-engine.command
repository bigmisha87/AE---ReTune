#!/bin/bash
# =====================================================================
#  ReTune - build the native engine for macOS
#
#  Automates every step of MAC-BUILD.md. Double-click to run, or from a
#  terminal:  bash build-mac-engine.command
#
#  Produces, in panel/engine/ :
#    warm_cache            (native macOS binary)
#    calibration_harness   (native macOS binary)
#    libonnxruntime.<ver>.dylib
#
#  Safe to re-run. Finished steps are skipped, so if the compile dies
#  half-way you can just run it again.
#
#  Takes 10-25 minutes the first time. JUCE is what takes so long.
# =====================================================================
set -uo pipefail

DIR="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
SRC="$DIR/reamix-src"
PANEL_ENGINE="$DIR/panel/engine"
LOG="$DIR/build-mac-engine.log"

ORT_ARM_VER="1.24.4"
ORT_X86_VER="1.20.1"

exec > >(tee "$LOG") 2>&1

say()  { printf "\n\033[1m== %s\033[0m\n" "$*"; }
ok()   { printf "   \033[32mok\033[0m  %s\n" "$*"; }
warn() { printf "   \033[33m!\033[0m   %s\n" "$*"; }
die()  {
  printf "\n\033[31mFAILED:\033[0m %s\n\n" "$*"
  printf "Full log: %s\n\n" "$LOG"
  [ -n "${RETUNE_NO_PAUSE:-}" ] || read -n 1 -s -r -p "Press any key to close..." || true
  exit 1
}

echo "======================================================="
echo " ReTune - macOS engine build"
echo " $(date)"
echo "======================================================="

# ---------------------------------------------------------------------
say "0/6  Checking prerequisites"
# ---------------------------------------------------------------------
[ -d "$DIR/panel" ]   || die "run this from the ReTune project folder (no panel/ next to it)"
[ -d "$DIR/patches" ] || die "run this from the ReTune project folder (no patches/ next to it)"

ARCH="$(uname -m)"
ok "architecture: $ARCH"
case "$ARCH" in
  arm64)  ORT_VER="$ORT_ARM_VER"; ORT_PKG="onnxruntime-osx-arm64-$ORT_ARM_VER";  CMAKE_ARCH_FLAGS=(-DCMAKE_OSX_ARCHITECTURES=arm64) ;;
  x86_64) ORT_VER="$ORT_X86_VER"; ORT_PKG="onnxruntime-osx-x86_64-$ORT_X86_VER"; CMAKE_ARCH_FLAGS=(-DCMAKE_OSX_ARCHITECTURES=x86_64 -DCMAKE_OSX_DEPLOYMENT_TARGET=10.15) ;;
  *) die "unsupported architecture: $ARCH" ;;
esac

if ! xcode-select -p >/dev/null 2>&1; then
  warn "Xcode Command Line Tools are missing. Installing..."
  xcode-select --install
  die "Finish the Xcode Command Line Tools install that just opened, then run this again."
fi
ok "Xcode Command Line Tools: $(xcode-select -p)"

if ! command -v cmake >/dev/null 2>&1; then
  if command -v brew >/dev/null 2>&1; then
    warn "cmake missing - installing via Homebrew"
    brew install cmake || die "brew install cmake failed"
  else
    die "cmake is not installed, and Homebrew isn't available.
   Install CMake from https://cmake.org/download/ and run this again."
  fi
fi
ok "cmake: $(cmake --version | head -1)"
command -v git >/dev/null 2>&1 || die "git is not installed"

# ---------------------------------------------------------------------
say "1/6  Fetching the engine source"
# ---------------------------------------------------------------------
if [ -d "$SRC/.git" ]; then
  ok "reamix-src already present - skipping clone"
else
  git clone --recurse-submodules --depth 1 \
      https://github.com/b451c/reamix.me.git "$SRC" \
    || die "git clone failed (check your network / repo access)"
  ok "cloned"
fi

# ---------------------------------------------------------------------
say "2/6  Applying the calibration-harness slider patch"
# ---------------------------------------------------------------------
PATCH_SRC="$DIR/patches/calibration_harness-sliders.patch"
[ -f "$PATCH_SRC" ] || die "patch not found: $PATCH_SRC"
cd "$SRC" || die "cannot enter $SRC"

# The patch file was authored on Windows: it carries a UTF-8 BOM and CRLF line
# endings. `git apply` rejects both outright ("does not match index" / "corrupt
# patch") even though the content is perfectly valid. Normalise into a temp copy
# and apply that. The original file on disk is never modified.
PATCH="$(mktemp)"
sed '1s/^\xEF\xBB\xBF//' "$PATCH_SRC" | tr -d '\r' > "$PATCH"

if git apply --reverse --check "$PATCH" >/dev/null 2>&1; then
  ok "patch already applied - skipping"
elif git apply --check "$PATCH" >/dev/null 2>&1; then
  git apply "$PATCH" || die "git apply failed"
  ok "patch applied (BOM/CRLF normalised)"
elif command -v patch >/dev/null 2>&1 && patch -p1 --dry-run --fuzz=3 < "$PATCH" >/dev/null 2>&1; then
  # Fallback: `patch` tolerates shifted context that git won't.
  patch -p1 --fuzz=3 < "$PATCH" || die "patch fallback failed"
  ok "patch applied via patch(1) with fuzz"
else
  rm -f "$PATCH"
  die "the patch does not apply to this checkout.
   The upstream repo has probably moved on since the patch was written.
   Inspect: $PATCH_SRC  against  $SRC/tools/calibration_harness.cpp"
fi
rm -f "$PATCH"

# ---------------------------------------------------------------------
say "3/6  Vendoring ONNX Runtime ($ORT_VER for $ARCH)"
# ---------------------------------------------------------------------
if [ -f "$SRC/vendor/onnxruntime/include/onnxruntime_cxx_api.h" ]; then
  ok "already vendored - skipping"
else
  mkdir -p "$SRC/vendor/onnxruntime"
  curl -fL "https://github.com/microsoft/onnxruntime/releases/download/v$ORT_VER/$ORT_PKG.tgz" \
    | tar xz --strip-components=1 -C "$SRC/vendor/onnxruntime" \
    || die "downloading/extracting ONNX Runtime failed"
fi
# CMake puts both CLI targets inside if(ORT_FOUND) and says nothing when it
# isn't - so a missing header here silently produces a build with no binaries.
[ -f "$SRC/vendor/onnxruntime/include/onnxruntime_cxx_api.h" ] \
  || die "onnxruntime_cxx_api.h still missing - CMake would skip both CLI targets"
ok "ONNX Runtime headers present"

# ---------------------------------------------------------------------
say "4/6  Compiling (10-25 minutes - JUCE dominates)"
# ---------------------------------------------------------------------
if [ -x "$SRC/build/calibration_harness" ] && [ -x "$SRC/build/warm_cache" ]; then
  ok "binaries already built - skipping (delete $SRC/build to force a rebuild)"
else
  cmake -S "$SRC" -B "$SRC/build" \
        -DCMAKE_BUILD_TYPE=Release -DREAMIX_BUILD_TESTS=OFF \
        "${CMAKE_ARCH_FLAGS[@]}" \
    || die "cmake configure failed"
  cmake --build "$SRC/build" -j"$(sysctl -n hw.ncpu)" || die "compile failed"
fi

# Unix Makefiles is single-config, so binaries land in build/ - not build/Release/.
for B in warm_cache calibration_harness; do
  [ -f "$SRC/build/$B" ] || die "expected binary missing after build: build/$B"
done
ok "both binaries built"

# ---------------------------------------------------------------------
say "5/6  Fixing the runtime library path"
# ---------------------------------------------------------------------
# CMake bakes this build tree's ABSOLUTE vendor/onnxruntime/lib path into the
# binaries' RPATH. Copy them anywhere else and they refuse to launch. Adding
# @loader_path makes them also look next to themselves - which is where the
# dylib ends up once installed.
for B in warm_cache calibration_harness; do
  if otool -l "$SRC/build/$B" | grep -q "@loader_path"; then
    ok "$B already has @loader_path"
  else
    install_name_tool -add_rpath @loader_path "$SRC/build/$B" \
      && ok "$B rpath patched" \
      || die "install_name_tool failed on $B"
  fi
done

# ---------------------------------------------------------------------
say "6/6  Installing into panel/engine/"
# ---------------------------------------------------------------------
mkdir -p "$PANEL_ENGINE"
cp "$SRC/build/warm_cache"          "$PANEL_ENGINE/" || die "copy warm_cache failed"
cp "$SRC/build/calibration_harness" "$PANEL_ENGINE/" || die "copy calibration_harness failed"

# Copy the VERSIONED dylib - that exact filename is baked into the binaries'
# load command. The unversioned libonnxruntime.dylib in the tarball is a plain
# duplicate, not a symlink, and copying that one leaves a loader error.
DYLIB=$(find "$SRC/vendor/onnxruntime/lib" -name "libonnxruntime.*.dylib" ! -name "libonnxruntime.dylib" | head -1)
[ -n "$DYLIB" ] || die "versioned libonnxruntime dylib not found"
cp "$DYLIB" "$PANEL_ENGINE/" || die "copy dylib failed"
ok "installed $(basename "$DYLIB")"

chmod +x "$PANEL_ENGINE/warm_cache" "$PANEL_ENGINE/calibration_harness"
xattr -dr com.apple.quarantine "$PANEL_ENGINE" 2>/dev/null || true

# ---------------------------------------------------------------------
say "Smoke test"
# ---------------------------------------------------------------------
# Should print a usage line. A loader error here means step 5 didn't take or
# the wrong dylib got copied.
OUT=$("$PANEL_ENGINE/calibration_harness" 2>&1 | head -5)
if echo "$OUT" | grep -qi "library not loaded\|image not found\|dyld"; then
  echo "$OUT"
  die "the binary cannot find its ONNX Runtime library (see above)"
fi
echo "$OUT" | sed 's/^/   /'
ok "engine runs"

echo
echo "======================================================="
echo " Done. Engine built for $ARCH."
echo
echo " Next:  double-click  panel/install-mac.command"
echo "        then restart After Effects."
echo "======================================================="
echo
echo "Log: $LOG"
echo
[ -n "${RETUNE_NO_PAUSE:-}" ] || read -n 1 -s -r -p "Press any key to close..." || true
echo
