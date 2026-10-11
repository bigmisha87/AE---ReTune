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
  [ -n "${RETUNE_NO_PAUSE:-}" ] || read -n 1 -s -r -p "Press any key to close..." || true
  exit 1
fi

echo "  Removing previous install (if any)..."
rm -rf "$DEST"
mkdir -p "$DEST"

# A ZXP installer app would have put a copy in system space, where CEP's
# signature verifier can't finish without admin rights - the panel then appears
# in Window > Extensions but silently refuses to open.
# https://github.com/Adobe-CEP/CEP-Resources/blob/master/ZXPSignCMD/KnownIssue2024.md
SYS_EXT="/Library/Application Support/Adobe/CEP/extensions"
if [ -d "$SYS_EXT" ]; then
  SYS_COPIES=$(find "$SYS_EXT" -maxdepth 1 \( -iname "*retune*" \) 2>/dev/null)
  if [ -n "$SYS_COPIES" ]; then
    echo
    echo "  Found a system-wide copy of ReTune (this one can't open):"
    echo "$SYS_COPIES" | sed 's/^/    /'
    read -r -p "  Remove it? (needs admin password) [Y/n] " ANSWER
    case "$ANSWER" in
      [nN]*) echo "  Skipped - two copies may appear in the menu." ;;
      *) echo "$SYS_COPIES" | while IFS= read -r p; do sudo rm -rf "$p" && echo "    removed: $p"; done ;;
    esac
    echo
  fi
fi

echo "  Copying files..."
cp -R "$DIR/CSXS"   "$DEST/CSXS"
cp -R "$DIR/client" "$DEST/client"
cp -R "$DIR/host"   "$DEST/host"
cp -R "$DIR/engine" "$DEST/engine"

# The engine binaries arrive without the executable bit (and quarantined,
# since they came out of a zip). Either would make the engine fail silently.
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
# Written as an explicit string, and covering CSXS 9-14. PlayerDebugMode is set
# PER CEP MAJOR - when a panel stops opening after a host upgrade, it's usually
# because the new host uses a major that was never enabled.
for V in 9 10 11 12 13 14; do
  defaults write "com.adobe.CSXS.$V" PlayerDebugMode -string "1" >/dev/null 2>&1 || true
done
killall cfprefsd >/dev/null 2>&1 || true

# Warn if the native engine for this platform isn't there.
if [ ! -f "$DEST/engine/calibration_harness" ]; then
  echo
  echo "  NOTE: the macOS engine binaries are not in this build."
  echo "        Audio processing will be unavailable until it is built."
  echo "        To build them: run build-mac-engine.command in the project root."
fi

echo
echo "  Done.  Now:"
echo "    1. Fully quit and reopen After Effects."
echo "    2. Window > Extensions > ReTune"
echo
[ -n "${RETUNE_NO_PAUSE:-}" ] || read -n 1 -s -r -p "Press any key to close..." || true
echo
