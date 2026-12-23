#!/usr/bin/env bash
set -euo pipefail
export DEVKITPRO=/opt/devkitpro
export PATH="/usr/local/bin:$DEVKITPRO/pacman/bin:$DEVKITPRO/tools/bin:$DEVKITPRO/devkitA64/bin:$PATH"

SCRIPT_DIR="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
PROJECT_DIR="$(cd "$SCRIPT_DIR/.." && pwd)"
NXJS_WORK="/var/tmp/sw2-main-build/nx.js"
if [ ! -f "$NXJS_WORK/source/runtime_js.c" ]; then
  echo "[error] no runtime build folder yet ($NXJS_WORK): run scripts/wsl-setup-and-build.sh once first" >&2
  exit 1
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

cmp -s "$PROJECT_DIR/nxjs-switch2/patch-v8-jit-stores.py" "$NXJS_WORK/patch-v8-jit-stores.py" || cp -f "$PROJECT_DIR/nxjs-switch2/patch-v8-jit-stores.py" "$NXJS_WORK/"
python3 "$PROJECT_DIR/nxjs-switch2/prepare-upstream.py"
# Only changed sources (by content), so make rebuilds just those.
rsync -rc --exclude runtime_js.c "$PROJECT_DIR/upstream/nx.js/source/" "$NXJS_WORK/source/"

cd "$NXJS_WORK"
make -f Makefile.switch2 -j"$(nproc)" V=1
cp -f "$NXJS_WORK/nxjs-switch2.nro" "$PROJECT_DIR/upstream/nx.js/nxjs-switch2.nro"
echo "[ok] Incremental Switch 2 runtime rebuild complete!"
