#!/usr/bin/env bash
# Tests launcher/src/game_delete.h (deleting a game, with or without its saves) on the PC, in WSL.
set -euo pipefail
PROJECT_DIR="$(cd "$(dirname "${BASH_SOURCE[0]}")/.." && pwd)"
T="$(mktemp -d)"
trap 'rm -rf "$T"' EXIT
g++ -std=c++20 -O1 -g -Wall -Wextra -fsanitize=address,undefined "$PROJECT_DIR/shared/test/game_delete_test.cpp" -o "$T/test"
mkdir "$T/work"
"$T/test" "$T/work"
