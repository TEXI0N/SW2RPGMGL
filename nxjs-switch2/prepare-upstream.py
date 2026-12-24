#!/usr/bin/env python3
"""
Prepare upstream/nx.js (git-ignored) for the Switch 2 runtime build, from what is in git:

  1. If upstream/nx.js is missing: clone nx.js and check out NXJS_COMMIT (the version our patches are made for).
  2. If missing: Brotli and woff2 (Google) at pinned versions into upstream/third_party; their decoder sources are
     copied into upstream/nx.js/source/third_party (built through the tp-*.c / tp-*.cc files in source/), for
     __drNative.woff2Decode (games' .woff2 fonts).
  3. Run our patch scripts in order: patch-nxjs-switch2.py, patch-nxjs-exit.py (also copies source/*.cc / *.h),
     patch-nxjs-audio.py. Each step skips itself when its marker is already in the file.

Safe to run again at any time. Used by scripts/wsl-setup-and-build.sh and scripts/wsl-rebuild-fast.sh.
"""
from pathlib import Path
import shutil
import subprocess
import sys

NXJS_REPO = "https://github.com/TooTallNate/nx.js.git"
NXJS_COMMIT = "1f0e898b79550433ab9761f141a44943e571da54"

# Decoders for .woff2 fonts (both MIT licensed).
THIRD_PARTY = {
    "brotli": ("https://github.com/google/brotli.git", "v1.2.1",
               ["c/common", "c/dec", "c/include/brotli", "LICENSE"]),
    "woff2": ("https://github.com/google/woff2.git", "v1.0.3",
              ["src/buffer.h", "src/port.h", "src/round.h", "src/store_bytes.h", "src/table_tags.h",
               "src/table_tags.cc", "src/variable_length.h", "src/variable_length.cc", "src/woff2_common.h",
               "src/woff2_common.cc", "src/woff2_dec.cc", "src/woff2_out.cc", "include/woff2", "LICENSE"]),
}

HERE = Path(__file__).resolve().parent
NXJS = HERE.parent / "upstream" / "nx.js"
TP_CLONES = HERE.parent / "upstream" / "third_party"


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



def fetch_third_party():
    for name, (repo, tag, parts) in THIRD_PARTY.items():
        clone = TP_CLONES / name
        if not (clone / ".git").is_dir():
            print(f"[prepare] cloning {name} {tag} -> {clone}")
            clone.parent.mkdir(parents=True, exist_ok=True)
            run("git", "clone", "--quiet", "--depth", "1", "--branch", tag, repo, str(clone))
        else:
            # a clone made for an older pin: move it to this tag first, or its old files would be copied
            at = subprocess.run(["git", "-C", str(clone), "describe", "--tags", "--exact-match"],
                                capture_output=True, text=True).stdout.strip()
            if at != tag and not at.endswith("/" + tag):
                print(f"[prepare] {name}: {at or '?'} -> {tag}")
                run("git", "-C", str(clone), "fetch", "--quiet", "--depth", "1", "origin", "tag", tag)
                run("git", "-C", str(clone), "checkout", "--quiet", "--force", tag)
        dest = NXJS / "source" / "third_party" / name
        if (dest / ".tag").is_file() and (dest / ".tag").read_text().strip() == tag:
            continue
        if dest.exists():
            shutil.rmtree(dest)
        for part in parts:
            src = clone / part
            if src.is_dir():
                shutil.copytree(src, dest / part, ignore=shutil.ignore_patterns("*_test*", "fuzz*", "*.bin", "*.bin.br"))
            else:
                (dest / part).parent.mkdir(parents=True, exist_ok=True)
                shutil.copyfile(src, dest / part)
        (dest / ".tag").write_text(tag + "\n")
        print(f"[prepare] {name} {tag} sources -> {dest}")


def main():
    fetch_nxjs()
    fetch_third_party()
    for step in ("patch-nxjs-switch2.py", "patch-nxjs-exit.py", "patch-nxjs-audio.py"):
        run(sys.executable, str(HERE / step))


if __name__ == "__main__":
    main()
