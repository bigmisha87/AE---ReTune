#!/bin/bash
# =====================================================================
#  ReTune - build the ZIP you send to other people
#
#  Double-click. Produces:  AE-ReTune-v<version>-install.zip
#
#  ReTune is different from the pure-JS panels: it ships NATIVE engine
#  binaries, which are per-platform machine code. Windows .exe files will
#  never run on a Mac and vice versa. This script reports exactly which
#  platforms the zip can serve, so you don't hand someone a build that
#  silently ships without working audio processing.
#
#  Both platforms' binaries can live in engine/ side by side - the
#  filenames don't collide, and retune.js picks by process.platform.
# =====================================================================
set -euo pipefail

DIR="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
PANEL="$DIR/panel"
MODEL_NAME="beat_this_final0.onnx"
MODEL_LOCAL="$HOME/Library/Application Support/reamix/models/$MODEL_NAME"

die() {
  printf "\nFAILED: %s\n\n" "$*"
  read -n 1 -s -r -p "Press any key to close..." || true
  exit 1
}

[ -f "$PANEL/CSXS/manifest.xml" ] || die "panel/CSXS/manifest.xml not found - run this from the ReTune project folder"

VERSION=$(grep -o 'ExtensionBundleVersion="[^"]*"' "$PANEL/CSXS/manifest.xml" | cut -d'"' -f2)
[ -n "$VERSION" ] || die "could not read the version from the manifest"

PANEL_VERSION=$(grep -o '<Extension Id="com.misha.retune.panel" Version="[^"]*"' "$PANEL/CSXS/manifest.xml" | grep -o 'Version="[^"]*"' | cut -d'"' -f2)
UI_VERSION=$(grep -o 'APP_VERSION = "[^"]*"' "$PANEL/client/js/main.js" | cut -d'"' -f2)
[ "$PANEL_VERSION" = "$VERSION" ] || die "manifest versions disagree: bundle=$VERSION panel=$PANEL_VERSION"
[ "$UI_VERSION" = "$VERSION" ] || die "UI version $UI_VERSION does not match manifest version $VERSION"

NAME="AE-ReTune-v$VERSION"
OUT="$DIR/$NAME-install.zip"

echo
echo "  Building the shareable zip for ReTune v$VERSION"
echo "  ------------------------------------------------"
echo

# ---------------------------------------------------------------------
#  Which platforms does the engine cover?
# ---------------------------------------------------------------------
HAS_WIN=0; HAS_MAC=0
[ -f "$PANEL/engine/warm_cache.exe" ] && [ -f "$PANEL/engine/calibration_harness.exe" ] && HAS_WIN=1
[ -f "$PANEL/engine/warm_cache" ]     && [ -f "$PANEL/engine/calibration_harness" ]     && HAS_MAC=1

echo "  Engine coverage:"
[ $HAS_WIN -eq 1 ] && echo "    Windows : yes" || echo "    Windows : NO  (audio processing unavailable)"
if [ $HAS_MAC -eq 1 ]; then
  echo "    macOS   : yes"
  DY=$(find "$PANEL/engine" -name "libonnxruntime.*.dylib" ! -name "libonnxruntime.dylib" 2>/dev/null | head -1)
  [ -n "$DY" ] || echo "        WARNING: no versioned libonnxruntime dylib next to the binaries."
  [ -n "$DY" ] || echo "                 The Mac engine will fail to launch. Re-run build-mac-engine.command."
else
  echo "    macOS   : NO  (audio processing unavailable)"
  echo "        To add it: run build-mac-engine.command, then run this again."
fi
echo
if [ $HAS_WIN -eq 0 ] && [ $HAS_MAC -eq 0 ]; then
  echo "  NOTE: no engine binaries at all. The panel can install, but"
  echo "        audio processing will be unavailable."
  echo
fi

# ---------------------------------------------------------------------
#  The beat model (~79MB) - optional, but avoids a first-run download
# ---------------------------------------------------------------------
MODEL_SRC=""
if   [ -f "$DIR/model/$MODEL_NAME" ];  then MODEL_SRC="$DIR/model/$MODEL_NAME"
elif [ -f "$PANEL/model/$MODEL_NAME" ]; then MODEL_SRC="$PANEL/model/$MODEL_NAME"
elif [ -f "$MODEL_LOCAL" ];            then MODEL_SRC="$MODEL_LOCAL"
fi

INCLUDE_MODEL=0
if [ -n "$MODEL_SRC" ]; then
  MSIZE=$(du -h "$MODEL_SRC" | cut -f1)
  echo "  Found the beat model ($MSIZE): $MODEL_SRC"
  echo "  Bundling it means the recipient doesn't download it on first analysis."
  echo
  # Time-limited so the script never blocks forever (it is also run
  # unattended). No answer within 20s = include it, which is the better
  # default for someone receiving the zip. Set RETUNE_NO_MODEL=1 to skip
  # without being asked at all.
  if [ -n "${RETUNE_NO_MODEL:-}" ]; then
    ANSWER="n"
    echo "  RETUNE_NO_MODEL is set - skipping the model."
  else
    ANSWER=""
    read -t 20 -r -p "  Include it? [Y/n] (defaults to Yes in 20s) " ANSWER || true
    echo
  fi
  case "$ANSWER" in
    [nN]*) INCLUDE_MODEL=0; echo "  Skipping - it downloads on first use." ;;
    *)     INCLUDE_MODEL=1; echo "  Including the model." ;;
  esac
else
  echo "  Beat model not found locally - the recipient's engine will download it"
  echo "  on first analysis. That's fine, just slower the first time."
fi
echo

# ---------------------------------------------------------------------
#  Stage
# ---------------------------------------------------------------------
STAGE=$(mktemp -d)
trap 'rm -rf "$STAGE"' EXIT
mkdir -p "$STAGE/$NAME"

# -L dereferences symlinks: CEP's verifier fails on packages containing them.
# logs/ and work/ are runtime scratch - never ship them.
for item in CSXS client host engine; do
  [ -d "$PANEL/$item" ] || continue
  cp -RL "$PANEL/$item" "$STAGE/$NAME/$item"
done
rm -rf "$STAGE/$NAME/logs" "$STAGE/$NAME/work"

for f in install-mac.command install-windows.bat uninstall-mac.command uninstall-windows.bat; do
  [ -f "$PANEL/$f" ] && cp "$PANEL/$f" "$STAGE/$NAME/$f"
done
[ -f "$DIR/MAC-BUILD.md" ] && cp "$DIR/MAC-BUILD.md" "$STAGE/$NAME/MAC-BUILD.md"

if [ $INCLUDE_MODEL -eq 1 ]; then
  mkdir -p "$STAGE/$NAME/model"
  cp "$MODEL_SRC" "$STAGE/$NAME/model/$MODEL_NAME"
fi

find "$STAGE/$NAME" \( -name ".DS_Store" -o -name "._*" -o -name "__MACOSX" \) -exec rm -rf {} + 2>/dev/null || true

# Executable bits must survive the zip, or the recipient gets
# "permission denied" on the installer and a dead engine.
chmod +x "$STAGE/$NAME"/*.command 2>/dev/null || true
for B in warm_cache calibration_harness; do
  [ -f "$STAGE/$NAME/engine/$B" ] && chmod +x "$STAGE/$NAME/engine/$B"
done

# ---------------------------------------------------------------------
#  Zip - build into temp, verify, then replace, so a failure can't leave
#  a truncated file that looks like a finished build.
# ---------------------------------------------------------------------
TMPZIP="$STAGE/out.zip"
( cd "$STAGE" && zip -r -q -X "$TMPZIP" "$NAME" ) || die "zip failed"
[ -s "$TMPZIP" ] || die "zip produced an empty archive"
unzip -t -qq "$TMPZIP" >/dev/null 2>&1 || die "the archive failed its integrity check"

rm -f "$OUT"
cp "$TMPZIP" "$OUT"
unzip -t -qq "$OUT" >/dev/null 2>&1 || { rm -f "$OUT"; die "the copied archive failed its integrity check"; }

SIZE=$(du -h "$OUT" | cut -f1)
FILES=$(unzip -l "$OUT" | tail -1 | awk '{print $2}')

echo "  Built: $(basename "$OUT")  ($SIZE, $FILES files) - integrity verified"
echo
echo "  Send that one file. Tell them to:"
echo "    1. Unzip it."
echo "    2. macOS   - right-click install-mac.command > Open, then confirm."
echo "       Windows - double-click install-windows.bat."
echo "    3. Fully quit and reopen After Effects."
echo "    4. Window > Extensions > ReTune"
echo
if [ $HAS_MAC -eq 0 ] || [ $HAS_WIN -eq 0 ]; then
  echo "  REMEMBER: this build only has the engine for:"
  [ $HAS_WIN -eq 1 ] && echo "    - Windows"
  [ $HAS_MAC -eq 1 ] && echo "    - macOS"
  echo "  On the other platform, audio processing will be unavailable."
  echo
fi
read -n 1 -s -r -p "Press any key to close..." || true
echo
