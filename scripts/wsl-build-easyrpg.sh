#!/usr/bin/env bash
# EasyRPG Player (RPG Maker 2000 / 2003) for the Switch 2 -> dist/easyrpg-switch2.nro and the sd-ready engines folder.
#
# Working folder (outside the repo): /var/tmp/easyrpg-sw2
#   player/        EasyRPG Player, pinned commit, reset and patched (scripts/patch-easyrpg-switch2.py) at every build
#   liblcf/        EasyRPG's RPG Maker data library, pinned commit
#   buildscripts/  EasyRPG's library build scripts; built once into buildscripts/switch (ICU, fmt, FluidSynth, ...)
# The libraries need unzip and libltdl-dev in WSL (sudo apt install unzip libltdl-dev).
set -euo pipefail
export DEVKITPRO=/opt/devkitpro
export PATH="$DEVKITPRO/devkitA64/bin:$DEVKITPRO/tools/bin:$DEVKITPRO/portlibs/switch/bin:$PATH"

SCRIPT_DIR="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
PROJECT_DIR="$(cd "$SCRIPT_DIR/.." && pwd)"
W=/var/tmp/easyrpg-sw2
DEPS="$W/buildscripts/switch"
CMAKE="$DEVKITPRO/portlibs/switch2/bin/aarch64-none-elf-cmake"

PLAYER_COMMIT=49822362ff4fa3c9cae17d52625fdd8096e83498  # 0.8.2
LIBLCF_COMMIT=2df84eb9dc9ce239dc0627763f7e4c92e9a2aabb  # 0.8.2
BUILDSCRIPTS_COMMIT=5b0a7bc1e16c5eb3c06ff14c63b6aef9293df3fb

# A repository at a given commit (a short hash works for repositories that are already there)
checkout() {  # dir url commit
  if [ ! -d "$1/.git" ]; then
    git clone -q "$2" "$1"
  fi
  if ! git -C "$1" cat-file -e "$3^{commit}" 2>/dev/null; then
    git -C "$1" fetch -q origin
  fi
  git -C "$1" checkout -q -f "$3"
}

mkdir -p "$W"
checkout "$W/player" https://github.com/EasyRPG/Player.git "$PLAYER_COMMIT"
checkout "$W/liblcf" https://github.com/EasyRPG/liblcf.git "$LIBLCF_COMMIT"

if [ ! -f "$DEPS/lib/libicuuc.a" ] || [ "$(cat "$W/libs.built" 2>/dev/null)" != "$BUILDSCRIPTS_COMMIT" ]; then
  echo "=== Building EasyRPG's libraries (once per pinned version) ==="
  # from scratch: libraries of two versions must not mix
  rm -rf "$W/buildscripts" "$W/build-player" "$W/liblcf.built"
  checkout "$W/buildscripts" https://github.com/EasyRPG/buildscripts.git "$BUILDSCRIPTS_COMMIT"
  (cd "$DEPS" && rm -f .patches-applied && bash 0_build_everything.sh)
  echo "$BUILDSCRIPTS_COMMIT" > "$W/libs.built"
fi

echo "=== liblcf ==="
if [ ! -f "$DEPS/lib/liblcf.a" ] || [ "$(cat "$W/liblcf.built" 2>/dev/null)" != "$LIBLCF_COMMIT" ]; then
  rm -rf "$W/build-liblcf" && mkdir -p "$W/build-liblcf"
  (cd "$W/build-liblcf" &&
    "$CMAKE" "$W/liblcf" -G Ninja -DCMAKE_BUILD_TYPE=Release -DCMAKE_INSTALL_PREFIX="$DEPS" -DCMAKE_PREFIX_PATH="$DEPS" \
      -DBUILD_SHARED_LIBS=OFF -DLIBLCF_UPDATE_MIMEDB=OFF -DLIBLCF_ENABLE_TOOLS=OFF -DLIBLCF_ENABLE_TESTS=OFF > cfg.log &&
    ninja > build.log && ninja install > /dev/null)
  echo "$LIBLCF_COMMIT" > "$W/liblcf.built"
fi

echo "=== Patching EasyRPG Player ==="
git -C "$W/player" checkout -q -- .
git -C "$W/player" clean -fdq
cp -f "$PROJECT_DIR/shared/sw2_json.h" "$W/player/src/sw2_json.h"  # settings in sw2rpgmgl.json (game_config.cpp)
cp -f "$PROJECT_DIR/shared/sw2_zipfs.h" "$W/player/src/sw2_zipfs.h"  # games in a .sw2zip (platform/switch/main.cpp)
python3 "$PROJECT_DIR/scripts/patch-easyrpg-switch2.py" "$W/player"

echo "=== EasyRPG Player ==="
mkdir -p "$W/build-player"
cd "$W/build-player"
# glad (GL loader) is in the Switch 1 portlibs; the Switch 2 toolchain's own include folders stay first
"$CMAKE" "$W/player" -G Ninja -DCMAKE_BUILD_TYPE=Release -DCMAKE_PREFIX_PATH="$DEPS" \
  -DCMAKE_FIND_ROOT_PATH="$DEPS;$DEVKITPRO/portlibs/switch2;$DEVKITPRO/portlibs/switch;$DEVKITPRO/libounce" \
  -DCMAKE_CXX_STANDARD_INCLUDE_DIRECTORIES="$DEVKITPRO/libounce/include;$DEVKITPRO/portlibs/switch2/include;$DEVKITPRO/portlibs/switch/include" \
  -DPLAYER_BUILD_LIBLCF=OFF > cfg.log
ninja

# The SW2RPGMGL version in the NRO, like the other engines
APP_VERSION="$(sed -n 's/^APP_VERSION *:= *//p' "$PROJECT_DIR/launcher/Makefile" | tr -dc '0-9A-Za-z.-')"
nacptool --create "EasyRPG Player" "EasyRPG Team / SW2RPGMGL" "$APP_VERSION" easyrpg.nacp > /dev/null
elf2nro easyrpg-player.elf easyrpg-switch2.nro --nacp=easyrpg.nacp --icon="$W/player/resources/switch/icon.jpg" > /dev/null

mkdir -p "$PROJECT_DIR/dist/sd-ready/switch/SW2RPGMGL/engines"
cp -f easyrpg-switch2.nro "$PROJECT_DIR/dist/easyrpg-switch2.nro"
cp -f easyrpg-switch2.nro "$PROJECT_DIR/dist/sd-ready/switch/SW2RPGMGL/engines/easyrpg-switch2.nro"
echo ""
echo "  easyrpg-switch2.nro BUILD COMPLETE! (v$APP_VERSION)"
