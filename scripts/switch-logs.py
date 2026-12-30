#!/usr/bin/env python3
"""
Fetches the logs from the Switch's FTP server and prints a short summary of each. Read only: nothing is changed there.

  python scripts/switch-logs.py                    all logs
  python scripts/switch-logs.py mz launcher        only these
  python scripts/switch-logs.py --shots 2          also the 2 newest screenshots / videos
  python scripts/switch-logs.py --local FILE...    summary of log files on the PC

The address is not in git: put it into scripts/switch-ftp.local (one line, like 192.168.1.20:5000) or SW2_FTP.
Everything lands in dist/switch-logs/ (git-ignored); the logs of the run before are kept as <name>.prev.log.
"""
import ftplib
import os
import re
import statistics
import sys
from pathlib import Path

ROOT = Path(__file__).resolve().parent.parent
OUT = ROOT / "dist" / "switch-logs"
LOGS = ["launcher", "mv", "mz", "mkxpz", "wolf", "easyrpg", "crash"]
LOG_DIR = "/switch/SW2RPGMGL/log"
ALBUM = "/Nintendo/Album"

PROBLEM = re.compile(r"\berror\b|exception|fatal|\[trap\]|\[crash\]|!! |crash|out of memory|not a function|not defined|"
                     r"could not|cannot |failed", re.I)
HARMLESS = re.compile(r"NoFileError|errors=0|returned 0x0|-> 0x0|\[diag\]|CustomizeErrorScreen|MV Error Log|\[games\] \+", re.I)


def address():
    f = ROOT / "scripts" / "switch-ftp.local"
    a = os.environ.get("SW2_FTP") or (f.read_text(encoding="utf-8").strip() if f.is_file() else "")
    a = re.sub(r"^ftp://|/+$", "", a)
    if not a:
        sys.exit(f"[error] no address: write it into {f.relative_to(ROOT).as_posix()}, for example 192.168.1.20:5000")
    host, _, port = a.partition(":")
    return host, int(port or 21)


def names(ftp, folder):
    lines = []
    ftp.cwd(folder)
    ftp.retrlines("LIST", lines.append)
    out = []
    for line in lines:
        p = line.split(None, 8)
        if len(p) == 9 and p[8] not in (".", ".."):
            out.append((p[8], line.startswith("d"), int(p[4])))
    return out


def fetch(ftp, folder, name, to):
    tmp = to.with_name(to.name + ".part")
    ftp.cwd(folder)
    with open(tmp, "wb") as f:
        ftp.retrbinary(f"RETR {name}", f.write)
    tmp.replace(to)


def newest_shots(ftp, count):
    found = []
    for y in sorted((n for n, d, _ in names(ftp, ALBUM) if d and n.isdigit()), reverse=True):
        for m in sorted((n for n, d, _ in names(ftp, f"{ALBUM}/{y}") if d), reverse=True):
            for day in sorted((n for n, d, _ in names(ftp, f"{ALBUM}/{y}/{m}") if d), reverse=True):
                folder = f"{ALBUM}/{y}/{m}/{day}"
                found += [(folder, n) for n in sorted((n for n, d, _ in names(ftp, folder) if not d), reverse=True)]
                if len(found) >= count:
                    return found[:count]
    return found


def summary(path):
    text = path.read_text(encoding="utf-8", errors="replace")
    lines = text.splitlines()
    print(f"\n=== {path.name}  ({len(lines)} lines)")

    def first(pattern):
        m = re.search(pattern, text, re.M)
        return m.group(1).strip() if m else ""

    title = first(r"Game Title:\s*(.+)$") or first(r"gameTitle:\s*(.+)$")
    when = first(r"^\s*Time:\s*(\S.*)$") or first(r"^\[(\d{4}-\d\d-\d\d \d\d:\d\d:\d\d)\]")
    version = first(r"SW2RPGMGL v(\d+\.\d+\.\d+)")
    head = [x for x in (title, f"v{version}" if version else "", when) if x]
    if head:
        print("  " + "  |  ".join(head))
    times = [float(m) for m in re.findall(r"^\[\s*(\d+(?:\.\d+)?)ms\]", text, re.M)]
    if times:
        print(f"  ran {times[-1] / 1000:.0f} s")
    fps = []
    paused = False  # the game stands still while the Quick Menu is open: that sample says nothing
    for line in lines:
        paused = paused or "quick menu" in line
        m = re.search(r"fps=(\d+(?:\.\d+)?).*?scene=(\w+)", line)
        if m:
            if not paused:
                fps.append((float(m.group(1)), m.group(2)))
            paused = False
    if fps:
        v = [f for f, _ in fps]
        low = min(fps)
        print(f"  fps: median {statistics.median(v):.0f}, lowest {low[0]:.0f} ({low[1]}), {len(v)} samples of 10 s")
    slow = [float(x) for x in re.findall(r"-hitch\] (\d+(?:\.\d+)?)ms", text)] or \
           [float(x) for x in re.findall(r"slow frame (\d+(?:\.\d+)?)ms", text)] or \
           [float(x) for x in re.findall(r"\[load\] frame of (\d+(?:\.\d+)?) ms", text)]
    if slow:
        print(f"  slow frames: {len(slow)}, median {statistics.median(slow):.0f} ms, longest {max(slow):.0f} ms")
    for m in re.findall(r"^.*\[jit\].*$", text, re.M)[-1:]:
        print("  " + m.strip()[:170])
    seen = {}
    for line in lines:
        if PROBLEM.search(line) and not HARMLESS.search(line):
            key = re.sub(r"^\[[^\]]*\]\s*", "", line).strip()[:170]
            seen[key] = seen.get(key, 0) + 1
    for key, n in list(seen.items())[:8]:
        print(f"  ! {key}" + (f"   (x{n})" if n > 1 else ""))
    if len(seen) > 8:
        print(f"  ! ... {len(seen) - 8} more")
    if not seen:
        print("  no errors")


def main():
    sys.stdout.reconfigure(encoding="utf-8", errors="replace")
    args = sys.argv[1:]
    if args[:1] == ["--local"]:
        for f in args[1:]:
            summary(Path(f))
        return
    shots = 0
    if "--shots" in args:
        i = args.index("--shots")
        if i + 1 >= len(args) or not args[i + 1].isdigit():
            sys.exit(__doc__.strip())
        shots = int(args[i + 1])
        del args[i:i + 2]
    unknown = [a for a in args if a not in LOGS]
    if unknown:
        sys.exit(__doc__.strip())
    host, port = address()
    OUT.mkdir(parents=True, exist_ok=True)
    ftp = ftplib.FTP(timeout=20)
    try:
        ftp.connect(host, port)
        ftp.login()
        there = {n: s for n, d, s in names(ftp, LOG_DIR) if not d}
        got = []
        for log in args or LOGS:
            name = f"{log}.log"
            if name not in there:
                if args:
                    print(f"[info] no {name} on the Switch")
                continue
            to = OUT / name
            new = OUT / f"{log}.new"
            try:
                fetch(ftp, LOG_DIR, name, new)
            except ftplib.error_perm as e:
                new.with_name(new.name + ".part").unlink(missing_ok=True)
                print(f"[info] {name}: {e} (is the launcher or the game still running?)")
                continue
            if to.is_file() and to.read_bytes() != new.read_bytes():
                to.replace(OUT / f"{log}.prev.log")
            new.replace(to)
            got.append(to)
        for folder, name in newest_shots(ftp, shots) if shots else []:
            fetch(ftp, folder, name, OUT / name)
            print(f"[ok] {(OUT / name).relative_to(ROOT).as_posix()}")
    except OSError as e:
        sys.exit(f"[error] {host}:{port}: {e}. Is the FTP server on the Switch running?")
    finally:
        ftp.close()
    for p in got:
        summary(p)


main()
