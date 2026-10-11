#!/bin/bash
# =====================================================================
#  ReTune - After Effects CEP panel uninstaller (macOS)
# =====================================================================
DEST="$HOME/Library/Application Support/Adobe/CEP/extensions/com.misha.retune"

echo
echo "  Removing ReTune from After Effects"
echo "  ------------------------------------"
echo "  $DEST"
echo

if [ -d "$DEST" ]; then
  rm -rf "$DEST"
  echo "  Removed."
else
  echo "  Not installed - nothing to remove."
fi

echo
echo "  (The beat model in ~/Library/Application Support/reamix/models is"
echo "   shared with other tools and was left in place.)"
echo
read -n 1 -s -r -p "Press any key to close..."
echo
