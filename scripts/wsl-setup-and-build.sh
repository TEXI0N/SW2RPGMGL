#!/usr/bin/env bash
# =============================================================================
# SW2RPGMGL: first-time setup + full build of the MV / MZ runtime (WSL Ubuntu)
#
# Installs (skipped when already there):
#   1. Ubuntu host build tools + Node.js 22 + pnpm
#   2. /opt/devkitpro + dkp-pacman + devkitA64 + nx.js portlibs
#      (switch-v8, switch-skia, switch-libuv, switch-ffmpeg, switch-ada) from ghcr.io/tootallnate/pacman-packages
#   3. ounce-devkit (libounce, ouncevk, libkaihen) from https://pkg.ouncebrew.org
# Then:
#   4. nxjs-switch2/prepare-upstream.py: nx.js at the pinned commit + our patches (upstream/nx.js)
#   5. builds the runtime in /var/tmp/sw2-main-build/nx.js -> upstream/nx.js/nxjs-switch2.nro
# Afterwards build the MV / MZ engines on Windows: `cd loader; npm ci; npm run build`.
# Later runtime changes only need scripts/wsl-rebuild-fast.sh.
# =============================================================================
set -euo pipefail

export DEBIAN_FRONTEND=noninteractive
SUDO=""
if [ "$(id -u)" -ne 0 ]; then
  SUDO="sudo"
fi

SCRIPT_DIR="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
PROJECT_DIR="$(cd "$SCRIPT_DIR/.." && pwd)"
NXJS_SRC="$PROJECT_DIR/upstream/nx.js"
OUNCE_DIR="$PROJECT_DIR/upstream/ounce-devkit"
OUNCE_REPO="https://github.com/ouncebrew/ounce-devkit.git"
OUNCE_COMMIT="5e957599bd498643d82e5470aec80da67a12685d"
NXJS_WORK="/var/tmp/sw2-main-build/nx.js"

echo "=== [1/5] Installing Ubuntu host prerequisites ==="
$SUDO apt-get update
$SUDO apt-get install -y --no-install-recommends \
  ca-certificates curl git jq make pkg-config python3 zstd xz-utils \
  build-essential gnupg dirmngr rsync libarchive13t64 || \
$SUDO apt-get install -y --no-install-recommends \
  ca-certificates curl git jq make pkg-config python3 zstd xz-utils \
  build-essential gnupg dirmngr rsync

if ! command -v node >/dev/null 2>&1 || [ "$(node -v | sed 's/^v//' | cut -d. -f1)" -lt 20 ]; then
  echo "=== Installing Node.js 22.x ==="
  curl -fsSL https://deb.nodesource.com/setup_22.x | $SUDO -E bash -
  $SUDO apt-get install -y nodejs
fi

if ! command -v pnpm >/dev/null 2>&1; then
  $SUDO npm install -g pnpm@10
fi

echo "=== [2/5] Pulling devkitPro + devkitA64 + nx.js portlibs (V8, Skia, libuv, FFmpeg) from ghcr.io ==="
PORTLIB_CACHE="/var/cache/demons-roots-nxjs-portlibs"
$SUDO mkdir -p "$PORTLIB_CACHE"
$SUDO python3 "$SCRIPT_DIR/fetch-nxjs-portlibs.py" "$PORTLIB_CACHE"

export DEVKITPRO=/opt/devkitpro
export DEVKITARM=/opt/devkitpro/devkitARM
export DEVKITPPC=/opt/devkitpro/devkitPPC
export PATH="/usr/local/bin:$DEVKITPRO/pacman/bin:$DEVKITPRO/tools/bin:$DEVKITPRO/devkitA64/bin:$PATH"

echo "=== [3/5] Installing ounce-devkit (libounce, ouncevk, libkaihen) from pkg.ouncebrew.org ==="
if [ ! -f "$DEVKITPRO/libounce/switch2_rules" ] || [ ! -f "$DEVKITPRO/portlibs/switch2/lib/libouncevk-gl.a" ]; then
  if [ ! -f "$OUNCE_DIR/install.sh" ]; then
    git clone --quiet "$OUNCE_REPO" "$OUNCE_DIR"
    git -C "$OUNCE_DIR" checkout --quiet "$OUNCE_COMMIT"
  fi
  tr -d '\r' < "$OUNCE_DIR/install.sh" | sh
else
  echo "[ok] ounce-devkit already installed (libounce + ouncevk + libkaihen)"
fi

echo "=== [4/5] Preparing upstream/nx.js, syncing nx.js to Linux ext4 & bundling runtime.js ==="
python3 "$PROJECT_DIR/nxjs-switch2/prepare-upstream.py"
mkdir -p "$(dirname "$NXJS_WORK")"
rsync -a --delete --exclude node_modules --exclude build --exclude build-switch2 --exclude .git "$NXJS_SRC/" "$NXJS_WORK/"
cp -f "$PROJECT_DIR/nxjs-switch2/Makefile.switch2" "$NXJS_WORK/Makefile.switch2"
cp -f "$PROJECT_DIR/nxjs-switch2/patch-v8-jit-stores.py" "$NXJS_WORK/"
sed -i 's|$(CURDIR)/../../nxjs-switch2/Makefile.switch2|$(CURDIR)/Makefile.switch2|g' "$NXJS_WORK/Makefile.switch2"

cd "$NXJS_WORK"
pnpm install --frozen-lockfile
pnpm build --filter @nx.js/runtime
pnpm bundle

echo "=== [5/5] Compiling nxjs-switch2.nro with ounce-devkit (libounce + OunceVK + libkaihen) ==="
mkdir -p "$NXJS_WORK/build-switch2"
python3 "$PROJECT_DIR/nxjs-switch2/patch-v8-nopac.py" \
  "$DEVKITPRO/portlibs/switch/lib/libv8_monolith.a" \
  "$NXJS_WORK/build-switch2/v8_snapshot_nopac.o"
make -f Makefile.switch2 -j"$(nproc)" V=1
cp -f "$NXJS_WORK/nxjs-switch2.nro" "$NXJS_SRC/nxjs-switch2.nro"
echo "[ok] Copied compiled Switch 2 runtime -> $NXJS_SRC/nxjs-switch2.nro"

echo ""
echo "==================================================================="
echo "  RUNTIME BUILD COMPLETE: $NXJS_SRC/nxjs-switch2.nro"
echo "  Next, on Windows: cd loader; npm ci; npm run build"
echo "==================================================================="
