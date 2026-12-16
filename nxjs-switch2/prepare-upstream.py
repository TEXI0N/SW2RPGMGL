#!/usr/bin/env python3
"""
Prepare upstream/nx.js (git-ignored) for the Switch 2 runtime build, from what is in git:

  1. If upstream/nx.js is missing: clone nx.js and check out NXJS_COMMIT (the version our patches are made for).
  2. Run our patch scripts in order: patch-nxjs-switch2.py, patch-nxjs-exit.py (also copies source/*.cc / *.h),
     patch-nxjs-audio.py. Each step skips itself when its marker is already in the file.

Safe to run again at any time. Used by scripts/wsl-setup-and-build.sh and scripts/wsl-rebuild-fast.sh.
"""
from pathlib import Path
import subprocess
import sys

NXJS_REPO = "https://github.com/TooTallNate/nx.js.git"
NXJS_COMMIT = "462203af39179fb630ae7fe981f3361b7147cdfb"

HERE = Path(__file__).resolve().parent
NXJS = HERE.parent / "upstream" / "nx.js"


def run(*args, cwd=None, check=True, quiet=False):
    return subprocess.run(list(args), cwd=cwd, check=check,
                          stdout=subprocess.DEVNULL if quiet else None,
                          stderr=subprocess.DEVNULL if quiet else None)


def fetch_nxjs():
    if (NXJS / "source").is_dir():
        return
    print(f"[prepare] cloning nx.js {NXJS_COMMIT[:7]} -> {NXJS}")
    NXJS.parent.mkdir(parents=True, exist_ok=True)
    run("git", "clone", "--quiet", NXJS_REPO, str(NXJS))
    run("git", "-C", str(NXJS), "checkout", "--quiet", NXJS_COMMIT)



def main():
    fetch_nxjs()
    for step in ("patch-nxjs-switch2.py", "patch-nxjs-exit.py", "patch-nxjs-audio.py"):
        run(sys.executable, str(HERE / step))


if __name__ == "__main__":
    main()
