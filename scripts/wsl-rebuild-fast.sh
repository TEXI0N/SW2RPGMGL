#!/usr/bin/env bash
set -euo pipefail
export DEVKITPRO=/opt/devkitpro
export PATH="/usr/local/bin:$DEVKITPRO/pacman/bin:$DEVKITPRO/tools/bin:$DEVKITPRO/devkitA64/bin:$PATH"

SCRIPT_DIR="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
PROJECT_DIR="$(cd "$SCRIPT_DIR/.." && pwd)"
NXJS_WORK="/var/tmp/dr-sw2-build/nx.js"

python3 "$PROJECT_DIR/nxjs-switch2/patch-nxjs-exit.py"
python3 "$PROJECT_DIR/nxjs-switch2/patch-nxjs-audio.py"
# Only changed sources (by content), so make rebuilds just those.
rsync -rc --exclude runtime_js.c "$PROJECT_DIR/upstream/nx.js/source/" "$NXJS_WORK/source/"

cd "$NXJS_WORK"
make -f Makefile.switch2 -j"$(nproc)" V=1
cp -f "$NXJS_WORK/nxjs-switch2.nro" "$PROJECT_DIR/upstream/nx.js/nxjs-switch2.nro"
echo "[ok] Incremental Switch 2 runtime rebuild complete!"
