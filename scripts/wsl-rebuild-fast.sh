#!/usr/bin/env bash
set -euo pipefail
export DEVKITPRO=/opt/devkitpro
export PATH="/usr/local/bin:$DEVKITPRO/pacman/bin:$DEVKITPRO/tools/bin:$DEVKITPRO/devkitA64/bin:$PATH"

SCRIPT_DIR="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
PROJECT_DIR="$(cd "$SCRIPT_DIR/.." && pwd)"
# Own folder: /var/tmp/dr-sw2-build is shared with the "SW2RPGMGL - Gem" JIT copy.
NXJS_WORK="/var/tmp/sw2-main-build/nx.js"
if [ ! -d "$NXJS_WORK" ]; then
  mkdir -p "$(dirname "$NXJS_WORK")"
  cp -a /var/tmp/dr-sw2-build/nx.js "$NXJS_WORK"
fi
# The Makefile again when it changed (new link flags need a relink: touch a source file).
sed 's|$(CURDIR)/../../nxjs-switch2/Makefile.switch2|$(CURDIR)/Makefile.switch2|g' \
  "$PROJECT_DIR/nxjs-switch2/Makefile.switch2" | sed 's/\r$//' > "$NXJS_WORK/Makefile.switch2.new"
if cmp -s "$NXJS_WORK/Makefile.switch2.new" "$NXJS_WORK/Makefile.switch2"; then
  rm -f "$NXJS_WORK/Makefile.switch2.new"
else
  mv -f "$NXJS_WORK/Makefile.switch2.new" "$NXJS_WORK/Makefile.switch2"
  echo "[info] Makefile.switch2 updated"
fi

python3 "$PROJECT_DIR/nxjs-switch2/patch-nxjs-exit.py"
python3 "$PROJECT_DIR/nxjs-switch2/patch-nxjs-audio.py"
# Only changed sources (by content), so make rebuilds just those.
rsync -rc --exclude runtime_js.c "$PROJECT_DIR/upstream/nx.js/source/" "$NXJS_WORK/source/"

cd "$NXJS_WORK"
make -f Makefile.switch2 -j"$(nproc)" V=1
cp -f "$NXJS_WORK/nxjs-switch2.nro" "$PROJECT_DIR/upstream/nx.js/nxjs-switch2.nro"
echo "[ok] Incremental Switch 2 runtime rebuild complete!"
