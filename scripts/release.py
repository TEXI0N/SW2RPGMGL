#!/usr/bin/env python3
"""
Version bump and release zip. Never commits, tags or pushes.

  python scripts/release.py version          the version in every place, and whether they agree
  python scripts/release.py bump 0.5.3       writes it everywhere and starts its release notes (then rebuild all engines)
  python scripts/release.py check            staged files: complete, same as dist/, right version, release notes filled
  python scripts/release.py zip              check, then dist/release-zips/SW2RPGMGL-vX.Y.Z-switch2.zip, then verify it

The launcher's updater needs the name and the layout of that zip (Updater in launcher/src/main.cpp).
"""
import hashlib
import re
import sys
import zipfile
from pathlib import Path

ROOT = Path(__file__).resolve().parent.parent
DIST = ROOT / "dist"
APP = DIST / "sd-ready" / "switch" / "SW2RPGMGL"
ENGINES = ["easyrpg", "mkxp-z", "mv-engine", "mz-engine", "wolf-engine"]
FILES = {"SW2RPGMGL.nro", "engines/nxjs.ini", "games/PUT_GAMES_HERE.txt"} | {f"engines/{e}-switch2.nro" for e in ENGINES}
FOLDERS = {"engines", "games", "log"}
V = r"(\d+\.\d+\.\d+)"

# file, pattern (its group is the version), how many of the matches are ours (the lock file has other packages too)
PLACES = [
    ("launcher/Makefile", rf"(?m)^APP_VERSION\s*:=\s*{V}", 1),
    ("launcher/src/main.cpp", rf'(?m)^#define SW2RPGMGL_VERSION "{V}"', 1),
    ("wolf-engine/Makefile", rf"(?m)^APP_VERSION\s*:=\s*{V}", 1),
    ("wolf-engine/src/main.cpp", rf'(?m)^#define SW2RPGMGL_VERSION "{V}"', 1),
    ("loader/package.json", rf'"version": "{V}"', 2),
    ("loader/package-lock.json", rf'"version": "{V}"', 2),
    ("loader/src/log.ts", rf"SW2RPGMGL_VERSION = '{V}'", 1),
    ("scripts/mkxpz/preload-compat-v2.rb", rf'(?m)^\s*VERSION = "{V}"', 1),
    ("loader/tools/test.mjs", rf"SW2RPGMGL_VERSION, '{V}'", 1),
    ("loader/tools/test.mjs", rf"must be bumped to {V}'", 1),
    ("loader/tools/test.mjs", rf"'SW2RPGMGL v{V} — RPG Maker M", 2),
    ("loader/tools/test.mjs", rf"diagnostics & v{V} sync", 1),
]


def read(rel):
    return (ROOT / rel).read_bytes().decode("utf-8")  # bytes: line endings stay as they are


def matches(rel, pattern, count):
    found = list(re.finditer(pattern, read(rel)))[:count]
    if len(found) != count:
        sys.exit(f"[error] {rel}: expected {count} x {pattern}, found {len(found)}. Update PLACES in this script.")
    return found


def versions():
    out = []
    for rel, pattern, count in PLACES:
        out += [(rel, m.group(1)) for m in matches(rel, pattern, count)]
    return out


def the_version():
    found = versions()
    if len({v for _, v in found}) != 1:
        for rel, v in found:
            print(f"  {v:8} {rel}")
        sys.exit("[error] the versions do not agree")
    return found[0][1]


def notes_path(v):
    return DIST / "release-notes" / f"RELEASE-NOTES-v{v}.md"


def bump(new):
    if not re.fullmatch(V, new):
        sys.exit("[error] a version looks like 0.5.3")
    old = the_version()
    if tuple(map(int, new.split("."))) <= tuple(map(int, old.split("."))):
        sys.exit(f"[error] {new} is not newer than {old}")
    for rel, pattern, count in PLACES:
        text = read(rel)
        for m in reversed(matches(rel, pattern, count)):
            text = text[:m.start(1)] + new + text[m.end(1):]
        (ROOT / rel).write_bytes(text.encode("utf-8"))
    assert the_version() == new
    print(f"[ok] {old} -> {new} in {len({p[0] for p in PLACES})} files")
    notes = notes_path(new)
    if notes.exists():
        print(f"[ok] {notes.name} is already there")
    else:
        head = notes_path(old).read_bytes().decode("utf-8").replace("\r\n", "\n").split("## New")[0].replace(old, new)
        notes.write_bytes((head + "## New\n\n## Faster\n\n## Fixed / improved\n").encode("utf-8"))
        print(f"[ok] started {notes.name}")
    print("Now rebuild the launcher and all engines.")


def check():
    v = the_version()
    bad = []
    have = {p.relative_to(APP).as_posix(): p for p in APP.rglob("*")}
    files = {n for n, p in have.items() if p.is_file()}
    folders = {n for n, p in have.items() if p.is_dir()}
    bad += [f"missing: {n}" for n in sorted(FILES - files) + sorted(FOLDERS - folders)]
    bad += [f"does not belong in a release: {n}" for n in sorted(files - FILES) + sorted(folders - FOLDERS)]
    top = {p.name for p in (DIST / "sd-ready").iterdir()} | {p.name for p in (DIST / "sd-ready" / "switch").iterdir()}
    bad += [f"does not belong in sd-ready: {n}" for n in sorted(top - {"switch", "SW2RPGMGL"})]
    for n in sorted(FILES & files):
        data = have[n].read_bytes()
        if n.endswith(".nro"):
            built = DIST / Path(n).name
            if not built.is_file() or built.read_bytes() != data:
                bad.append(f"{n} is not the file in dist/")
            if data[16:20] != b"NRO0":
                bad.append(f"{n} is not an .nro")
            if v.encode() not in data:
                bad.append(f"{n} does not contain {v}: rebuild it")
        elif n.endswith("nxjs.ini"):
            norm = lambda b: b.replace(b"\r\n", b"\n")
            if norm(data) != norm((ROOT / "loader" / "romfs" / "nxjs.ini").read_bytes()):
                bad.append("engines/nxjs.ini is not loader/romfs/nxjs.ini: rebuild the loader")
    notes = notes_path(v)
    if not notes.is_file():
        bad.append(f"no {notes.name}")
    else:
        text = notes.read_text(encoding="utf-8")
        if not re.search(r"(?m)^- ", text):
            bad.append(f"{notes.name} is still empty")
        if f"SW2RPGMGL-v{v}-switch2.zip" not in text:
            bad.append(f"{notes.name} does not name this version's zip")
    for b in bad:
        print(f"[error] {b}")
    if bad:
        sys.exit(1)
    print(f"[ok] v{v}: {len(FILES)} files staged, all with the right version")
    return v


def make_zip():
    v = check()
    out = DIST / "release-zips" / f"SW2RPGMGL-v{v}-switch2.zip"
    out.parent.mkdir(exist_ok=True)
    tmp = out.with_suffix(".tmp")
    root = DIST / "sd-ready"
    entries = [root] + sorted(root.rglob("*"), key=lambda p: p.relative_to(DIST).as_posix().lower())
    with zipfile.ZipFile(tmp, "w", zipfile.ZIP_DEFLATED, compresslevel=9) as z:
        for p in entries:
            z.write(p, p.relative_to(DIST).as_posix())
    with zipfile.ZipFile(tmp) as z:
        if z.testzip() is not None:
            sys.exit("[error] the zip is damaged")
        want = {p.relative_to(DIST).as_posix() + ("/" if p.is_dir() else "") for p in entries}
        if set(z.namelist()) != want:
            sys.exit("[error] the zip has the wrong files")
        for p in entries:
            if p.is_file() and z.read(p.relative_to(DIST).as_posix()) != p.read_bytes():
                sys.exit(f"[error] {p.name} is different in the zip")
    tmp.replace(out)
    print(f"[ok] {out.relative_to(ROOT).as_posix()}: {len(entries)} entries, {out.stat().st_size / 1e6:.1f} MB")
    print(f"     sha256 {hashlib.sha256(out.read_bytes()).hexdigest()}")


def main():
    a = sys.argv[1:]
    if a == ["version"]:
        for rel, v in versions():
            print(f"  {v:8} {rel}")
        print(f"[ok] {the_version()} everywhere")
    elif len(a) == 2 and a[0] == "bump":
        bump(a[1])
    elif a == ["check"]:
        check()
    elif a == ["zip"]:
        make_zip()
    else:
        sys.exit(__doc__.strip())


main()
