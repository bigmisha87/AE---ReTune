#!/bin/bash
# =====================================================================
#  ReTune - install everything (macOS)
#
#  ONE file. Right-click > Open (Gatekeeper blocks a plain double-click
#  on files that came from the internet).
#
#  The panel needs a native engine. Release packages already include it;
#  source checkouts can build it here when it is missing (10-25 min).
#
#  Safe to re-run. If the engine build fails half-way, run this again and
#  it picks up where it stopped.
# =====================================================================
set -uo pipefail

DIR="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
BUILD="$DIR/build-mac-engine.command"
INSTALL="$DIR/panel/install-mac.command"
ENGINE="$DIR/panel/engine"
MODEL_SRC="$DIR/model/beat_this_final0.onnx"
MODEL_DEST="$HOME/Library/Application Support/reamix/models"

# Child scripts skip their own "press any key" pause when this is set, so the
# whole run reads as one flow instead of three separate windows.
export RETUNE_NO_PAUSE=1

bye() {
  echo
  read -n 1 -s -r -p "Press any key to close..." || true
  echo
  exit "${1:-0}"
}

die() { printf "\nFAILED: %s\n" "$*"; bye 1; }

command -v clear >/dev/null 2>&1 && [ -t 1 ] && clear
echo "============================================================"
echo "  ReTune - install for macOS"
echo "============================================================"
echo

[ -f "$INSTALL" ] || die "panel/install-mac.command not found. Run this from the ReTune project folder."

# ---------------------------------------------------------------------
#  Is the Mac engine already here?
# ---------------------------------------------------------------------
HAVE_ENGINE=0
if [ -f "$ENGINE/warm_cache" ] && [ -f "$ENGINE/calibration_harness" ]; then
  HAVE_ENGINE=1
fi

DO_BUILD=0

if [ $HAVE_ENGINE -eq 1 ]; then
  echo "  The macOS audio engine is already present."
  echo "  Skipping the build and going straight to install."
  echo
elif [ ! -f "$BUILD" ]; then
  echo "  NOTE: build-mac-engine.command is missing, so the engine can't be"
  echo "        built. The panel can install, but audio processing won't run."
  echo
else
  echo "  ReTune needs its native audio engine."
  echo "  Building it takes 10-25 minutes the first time."
  echo
  echo "  Your copy currently has the Windows engine only, so audio"
  echo "  processing on this Mac is unavailable until it is built."
  echo
  read -r -p "  Build the macOS audio engine now? [y/N] " ANSWER
  echo
  case "$ANSWER" in
    [yY]*) DO_BUILD=1 ;;
    *)     echo "  Skipping the build. The panel will install, but audio"
           echo "  processing won't run until the engine is built."
           echo ;;
  esac
fi

# ---------------------------------------------------------------------
#  Step 1 - build the engine (optional)
# ---------------------------------------------------------------------
if [ $DO_BUILD -eq 1 ]; then
  echo "============================================================"
  echo "  STEP 1 of 2 - building the audio engine"
  echo "  This is the long part. Grab a coffee."
  echo "============================================================"
  echo

  if bash "$BUILD"; then
    echo
    echo "  Engine built."
  else
    echo
    echo "  ------------------------------------------------------------"
    echo "  The engine build did not finish."
    echo "  Details: $DIR/build-mac-engine.log"
    echo
    echo "  The panel can still install, but audio processing will remain"
    echo "  unavailable. Run this file again to retry the engine build."
    echo "  ------------------------------------------------------------"
    echo
    read -r -p "  Continue and install the panel anyway? [Y/n] " CONT
    case "$CONT" in [nN]*) echo "  Stopped."; bye 1 ;; esac
    echo
  fi
fi

# ---------------------------------------------------------------------
#  Step 2 - install the panel
# ---------------------------------------------------------------------
echo "============================================================"
if [ $DO_BUILD -eq 1 ]; then
  echo "  STEP 2 of 2 - installing the panel"
else
  echo "  Installing the panel"
fi
echo "============================================================"
echo

bash "$INSTALL" || die "the panel installer reported a problem (see above)"

# In a development checkout the model sits beside panel/, while release ZIPs
# put it beside panel/install-mac.command. Cover both layouts so this one-click
# installer is equivalent to installing the packaged release.
if [ -f "$MODEL_SRC" ]; then
  echo "  Installing the beat-detection model..."
  mkdir -p "$MODEL_DEST" || die "could not create the model folder"
  cp "$MODEL_SRC" "$MODEL_DEST/" || die "could not install the beat model"
fi

# ---------------------------------------------------------------------
#  Report what the result actually is
# ---------------------------------------------------------------------
FINAL_ENGINE=0
if [ -f "$ENGINE/warm_cache" ] && [ -f "$ENGINE/calibration_harness" ]; then
  FINAL_ENGINE=1
fi

echo
echo "============================================================"
echo "  Done."
echo "============================================================"
if [ $FINAL_ENGINE -eq 1 ]; then
  echo
  echo "  Audio engine : available"
else
  echo
  echo "  Audio engine : NOT available"
  echo "                 Run this file again and answer 'y' to add it."
fi
echo
echo "  Now:"
echo "    1. Quit After Effects completely (Cmd+Q, not just the window)."
echo "    2. Open it again."
echo "    3. Window > Extensions > ReTune"
echo
bye 0
