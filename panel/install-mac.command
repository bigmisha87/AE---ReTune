#!/bin/bash
# =====================================================================
#  ReTune - After Effects CEP panel installer (macOS)
#  Double-click this file in Finder. It copies the panel into your
#  per-user CEP extensions folder and enables unsigned extensions, so
#  no admin password is needed. Re-running it re-installs cleanly.
#
#  If macOS refuses to run it ("cannot be opened"), right-click the
#  file > Open, then confirm; or run once:  chmod +x install-mac.command
# =====================================================================
set -e

DIR="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
DEST="$HOME/Library/Application Support/Adobe/CEP/extensions/com.misha.retune"
MODELDIR="$HOME/Library/Application Support/reamix/models"

echo
echo "  Installing ReTune for After Effects"
echo "  --------------------------------------"
echo "  From: $DIR"
echo "  To:   $DEST"
echo

if [ ! -f "$DIR/CSXS/manifest.xml" ]; then
  echo "  ERROR: run this from the ReTune folder"
  echo "  (CSXS/manifest.xml was not found next to this script)."
  echo
  read -n 1 -s -r -p "Press any key to close..."
  exit 1
fi

echo "  Removing previous install (if any)..."
rm -rf "$DEST"
mkdir -p "$DEST"

echo "  Copying files..."
cp -R "$DIR/CSXS"   "$DEST/CSXS"
cp -R "$DIR/client" "$DEST/client"
cp -R "$DIR/host"   "$DEST/host"
cp -R "$DIR/engine" "$DEST/engine"

# The engine binaries arrive without the executable bit (and quarantined,
# since they came out of a zip). Both would make Remix mode fail silently.
echo "  Preparing the engine binaries..."
for B in warm_cache calibration_harness; do
  [ -f "$DEST/engine/$B" ] && chmod +x "$DEST/engine/$B"
done
xattr -dr com.apple.quarantine "$DEST/engine" >/dev/null 2>&1 || true

# The AI beat model (79MB). Bundled so a fresh machine needs no download;
# if missing from the bundle, the engine downloads it on first analysis.
if [ -f "$DIR/model/beat_this_final0.onnx" ]; then
  echo "  Installing the beat-detection model..."
  mkdir -p "$MODELDIR"
  cp "$DIR/model/beat_this_final0.onnx" "$MODELDIR/"
fi

echo "  Enabling unsigned extensions (PlayerDebugMode)..."
for V in 9 10 11 12; do
  defaults write "com.adobe.CSXS.$V" PlayerDebugMode 1 >/dev/null 2>&1 || true
done
killall cfprefsd >/dev/null 2>&1 || true

echo
echo "  Done.  Now:"
echo "    1. Fully quit and reopen After Effects."
echo "    2. Window > Extensions > ReTune"
echo
read -n 1 -s -r -p "Press any key to close..."
echo
