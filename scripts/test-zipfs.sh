#!/usr/bin/env bash
# Tests shared/sw2_zipfs.h (playing straight from a .sw2zip) on the PC, in WSL. The archives are made by Windows'
# tar.exe with the options of make-ftp-safe-pack.bat.
set -euo pipefail
PROJECT_DIR="$(cd "$(dirname "${BASH_SOURCE[0]}")/.." && pwd)"
T="$(mktemp -d)"
WT="$(mktemp -d "$PROJECT_DIR/dist/zipfs-test.XXXX")"  # on the Windows drive: tar.exe reads and writes here
trap 'rm -rf "$T" "$WT"' EXIT
mkdir -p "$WT/Game/www/"{data,js,img,save} "$WT/Game/empty" "$T/games/Plain" "$T/games/Both"
cd "$WT"
python3 - <<'PY'
import random
random.seed(1)
def w(p, b): open("Game/" + p, "wb").write(b)
w("Game.ini", b"[Game]\r\nTitle=Test\r\n")
for i in range(1, 9): w(f"www/data/Map{i:03}.json", random.randbytes(random.randrange(10, 9000)))
w("www/data/System.json", b'{"gameTitle":"T"}'); w("www/js/plugins.js", b"var $plugins=[];"); w("www/js/zero.js", b"")
w("www/img/big.bin", random.randbytes(1500000)); w("www/img/a b (1)!$.png", random.randbytes(777))
w("www/save/global.rpgsave", b"G"); w("www/save/old.rpgsave", b"OLD")
PY
find Game -mindepth 1 -type d | sort > dirs
find Game -type f | sort > files
cat dirs files > all
{ cat dirs; head -5 files; } > p1
tail -n +6 files > p2
pack() { /mnt/c/Windows/System32/tar.exe -c -n --format zip --options "zip:compression=$3" -f "$1" -T "$2"; }
pack Game.sw2zip all store
pack Split.part1.sw2zip p1 store
pack Split.part2.sw2zip p2 store
pack Deflated.sw2zip all deflate
cp ./*.sw2zip "$T/games/"
head -c 900000 Game.sw2zip > "$T/games/Cut.sw2zip"
cp Game.sw2zip "$T/games/Both.sw2zip"
printf outside > "$T/note.txt"
g++ -std=c++17 -O1 -g -Wall -Wextra -fsanitize=address,undefined -I"$PROJECT_DIR/shared/test" \
  "$PROJECT_DIR/shared/test/zipfs_test.cpp" -o "$T/test" -pthread
"$T/test" "$T" "$WT/Game"
