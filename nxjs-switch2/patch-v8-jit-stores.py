#!/usr/bin/env python3
"""
Make switch-v8's JIT code writes work with kaiHEN's JIT (post-link step on nxjs-switch2.elf).

switch-v8 sends every write into V8's code range through `horizon_jit_rw_delta(addr)` and stores to addr + delta.
On Switch 1 that is a second mapping of the same memory. With kaiHEN it is a separate staging buffer: V8 reads the
old bytes back through the executable address until RO copies them over. That broke Isolate::New with `jit = on`.

This script follows each `bl horizon_jit_rw_delta` result through its function and collects every instruction that
writes through it. Each such store is replaced by `bl <stub>`; the stub (in the space reserved by
source/jit-publish-switch2.cc) does the original store and then publishes those bytes. memset / memcpy /
CopyBytes / MemoryChunk constructor calls on such an address go to publishing versions instead. So the executable
view is up to date before every read, as on Switch 1. A publish costs about 22 us however small it is, so stores that
are certain to be followed by another publish before anything can read them wait for that one (find_grouped).

Anything the script cannot follow (a spilled pointer, an unknown callee, an unknown store) stops the build.
Running it again on a patched file does nothing. Without the JIT the stubs only do the store.
"""
import re
import struct
import subprocess
import sys
import tempfile
from array import array
from pathlib import Path

BIN = "/opt/devkitpro/devkitA64/bin/aarch64-none-elf-"
STUB_SIZE = 32
MAGIC_WORD = 0xd4395ae0  # brk #0xcad7: first word of the unpatched stub area

CTOR = "_ZN2v88internal11MemoryChunkC1ENS_4base5FlagsINS1_4FlagEmmEEPNS0_8BasePageE"
LARGE_PAGE = ("_ZN2v88internal15MemoryAllocator17AllocateLargePageEPNS0_16LargeObjectSpaceEmNS0_13ExecutabilityE"
              "NS0_14AllocationHintE")
CALLS = {
    "memset": "sw2_jit_memset",
    "memcpy": "sw2_jit_memcpy",
    "memmove": "sw2_jit_memmove",
    "_ZN2v88internal9CopyBytesIhEEvPT_PKS2_m": "sw2_jit_memcpy",
    CTOR: "sw2_jit_memory_chunk_ctor",
}
STORE_SIZE = {"strb": 1, "sturb": 1, "stlrb": 1, "strh": 2, "sturh": 2, "stlrh": 2}
REG_SIZE = {"b": 1, "h": 2, "w": 4, "s": 4, "x": 8, "d": 8, "q": 16}
NO_DEST = {"cmp", "cmn", "tst", "ccmp", "ccmn", "nop", "fcmp", "dmb", "dsb", "isb", "prfm", "brk", "udf", "bti", "msr"}


class Fail(Exception):
    pass


def main():
    if len(sys.argv) not in (2, 3):
        print(f"Usage: {sys.argv[0]} <nxjs-switch2.elf> [report.txt]", file=sys.stderr)
        return 2
    path = Path(sys.argv[1])
    data = bytearray(path.read_bytes())

    # Executable PT_LOAD
    phoff = struct.unpack_from("<Q", data, 32)[0]
    phentsize, phnum = struct.unpack_from("<HH", data, 54)
    for i in range(phnum):
        p_type, p_flags, p_off, p_va, _, p_filesz = struct.unpack_from("<IIQQQQ", data, phoff + i * phentsize)
        if p_type == 1 and p_flags & 1:
            break
    else:
        raise Fail("no executable segment")
    to_off = lambda va: va - p_va + p_off

    syms, starts = {}, []
    nm = subprocess.run([BIN + "nm", "-n", str(path)], check=True, capture_output=True, text=True).stdout
    for line in nm.splitlines():
        m = re.match(r"([0-9a-f]+) ([a-zA-Z]) (\S+)$", line)
        if not m:
            continue
        va = int(m[1], 16)
        syms.setdefault(m[3], va)
        if m[2] in "tTwW" and not m[3].startswith("$"):
            starts.append(va)
    starts = sorted(set(starts))
    by_va = {}
    for name in CALLS:
        if name in syms:
            by_va.setdefault(syms[name], name)
    need = [RELOCATE, LARGE_PAGE, CTOR, "horizon_jit_rw_delta", "sw2_jit_stubs", "sw2_jit_stubs_end", "sw2_jit_store_common"] + sorted(set(CALLS.values()))
    missing = [n for n in need if n not in syms]
    if missing:
        raise Fail(f"symbols missing: {missing}")
    delta_va, stubs_va, stubs_end = syms["horizon_jit_rw_delta"], syms["sw2_jit_stubs"], syms["sw2_jit_stubs_end"]

    if struct.unpack_from("<I", data, to_off(stubs_va))[0] != MAGIC_WORD:
        print("[jit-stores] already patched")
        return 0

    # Every direct call to horizon_jit_rw_delta
    words = array("I", bytes(data[p_off:p_off + (p_filesz & ~3)]))
    calls, relocates = [], 0
    for i, w in enumerate(words):
        if w >> 26 in (0x25, 0x05):
            imm = w & 0x3ffffff
            if imm & 0x2000000:
                imm -= 0x4000000
            target = p_va + (i + imm) * 4
            if target == delta_va:
                calls.append(p_va + i * 4)
            relocates += target == syms[RELOCATE]
    # The analysis below was checked by hand for this exact library: a different count means a different V8.
    lib = "/opt/devkitpro/portlibs/switch/lib/libv8_monolith.a"
    if len(calls) != EXPECTED_CALLS:
        raise Fail(f"{len(calls)} calls to horizon_jit_rw_delta, expected {EXPECTED_CALLS}: {lib} changed, check it again")

    if relocates != 1:
        raise Fail(f"{relocates} calls to RelocateFromDesc, expected 1")

    import bisect
    funcs = {}
    for c in calls:
        i = bisect.bisect_right(starts, c) - 1
        funcs.setdefault(starts[i], starts[i + 1])

    sites, redirects, report = {}, {}, []
    names = {}
    for n, va in syms.items():
        names.setdefault(va, n)
    code = disassemble(data, funcs, to_off)
    for start, end in funcs.items():
        analyse(names.get(start, hex(start)), names, code, start, end, delta_va, by_va, sites, redirects, report)

    # A code object over 128 KiB gets a page of its own. AllocateLargePage writes that page's header without asking for
    # the delta, straight to the executable address: sw2_jit_memory_chunk_ctor translates it.
    large = syms[LARGE_PAGE]
    ctor_calls = [large + i for i in range(0, starts[bisect.bisect_right(starts, large)] - large, 4)
                  if branch_target(data, to_off, large + i) == syms[CTOR]]
    if len(ctor_calls) != 1:
        raise Fail(f"{len(ctor_calls)} MemoryChunk constructor calls in AllocateLargePage, expected 1")
    if ctor_calls[0] not in redirects:
        redirects[ctor_calls[0]] = (CTOR, True)
        report.append(f"{LARGE_PAGE} {ctor_calls[0]:#x} call {CTOR} (executable address)")

    grouped = find_grouped(names, code, funcs, delta_va, syms[RELOCATE], sites, redirects)
    for va in grouped:
        report.append(f"{va:#x} grouped with the next publish")

    if len(sites) * STUB_SIZE > stubs_end - stubs_va:
        raise Fail(f"{len(sites)} stubs do not fit")

    def branch(frm, to, link):
        d = (to - frm) >> 2
        if not -(1 << 25) <= d < (1 << 25):
            raise Fail("branch out of range")
        return (0x94000000 if link else 0x14000000) | (d & 0x3ffffff)

    put = lambda va, w: struct.pack_into("<I", data, to_off(va), w)
    common = syms["sw2_jit_store_common"]
    for k, (va, (add_word, size)) in enumerate(sorted(sites.items())):
        s = stubs_va + k * STUB_SIZE
        orig = struct.unpack_from("<I", data, to_off(va))[0]
        put(s, orig)
        put(s + 4, 0xa9bf47f0)                     # stp x16, x17, [sp, #-16]!
        put(s + 8, add_word)                       # add x16, <address>
        put(s + 12, 0xd2800000 | (size | (GROUPED if va in grouped else 0)) << 5 | 17)   # mov x17, #size
        put(s + 16, branch(s + 16, common, False))
        put(va, branch(va, s, True))
    if not sites:
        raise Fail("no stores found")
    for va, (callee, link) in redirects.items():
        put(va, branch(va, syms[CALLS[callee]], link))

    path.write_bytes(data)
    if len(sys.argv) == 3:
        Path(sys.argv[2]).write_text("\n".join(report) + "\n")
    print(f"[jit-stores] {len(calls)} delta calls in {len(funcs)} functions: "
          f"{len(sites)} stores and {len(redirects)} calls now publish, {len(grouped)} of the stores grouped")
    return 0


def branch_target(data, to_off, va):
    """Where the `bl` at va goes, or None."""
    w = struct.unpack_from("<I", data, to_off(va))[0]
    if w >> 26 != 0x25:
        return None
    imm = w & 0x3ffffff
    return va + (imm - 0x4000000 if imm & 0x2000000 else imm) * 4


GROUPED = 0x100   # flag in the size given to sw2_jit_published
RELOCATE = ("__wrap__ZN2v88internal17InstructionStream16RelocateFromDescERNS0_21WritableJitAllocationEPNS0_4HeapERKNS0_8"
            "CodeDescEmRKNS0_25PerThreadAssertScopeEmptyILb0EJLNS0_19PerThreadAssertTypeE1ELSA_2EEEE")
# Functions whose stores may wait for the next publish. Checked by hand: between such a store and that publish they load
# only from the stack, the code description and their arguments, never from the object being written.
GROUP_IN = {
    "_ZN2v88internal7Factory11CodeBuilder13BuildInternalEb",
    "_ZN2v88internal4Heap30CreateFillerObjectAtBackgroundERKNS0_17WritableFreeSpaceE",
}


def find_grouped(names, code, funcs, delta_va, relocate_va, sites, redirects):
    """Stores after which every path reaches another publish before any return or unknown call.

    The wrapped RelocateFromDesc publishes what is pending first, and leaves its own writes pending: the same must hold
    for the code after each call to it."""
    ends = {}

    def always_publishes(va, start, end, waiting):
        seen, work = set(), [va + 4]
        while work:
            va = work.pop()
            if va in seen:
                continue
            seen.add(va)
            if not start <= va < end or va not in code:
                return False
            mn, ops = code[va]
            if va in redirects:
                continue
            if va in sites:
                if va in waiting:       # grouped itself: keep looking for the publish after it
                    work.append(va + 4)
                continue
            if mn in ("ret", "br", "blr", "brk", "udf"):
                return False
            if mn in ("b", "bl"):
                target = int(ops[0], 16)
                if target == relocate_va and mn == "bl":
                    continue
                if mn == "bl":
                    if names.get(target) in NO_RETURN:
                        continue
                    if target != delta_va:
                        return False
                    work.append(va + 4)
                elif start <= target < end:
                    work.append(target)
                else:
                    return False
                continue
            if mn.startswith("b.") or mn in ("cbz", "cbnz", "tbz", "tbnz"):
                work.append(int(ops[-1], 16))
            work.append(va + 4)
        return True

    grouped = set()
    for start, end in funcs.items():
        # Everything that calls the wrapped RelocateFromDesc must publish after it.
        for va in range(start, end, 4):
            mn, ops = code.get(va, ("", []))
            if mn in ("b", "bl") and int(ops[0], 16) == relocate_va:
                if mn == "b" or not always_publishes(va, start, end, set()):
                    raise Fail(f"{names.get(start)}: no publish after RelocateFromDesc at {va:#x}")
                ends[va] = True
        if names.get(start) not in GROUP_IN:
            continue
        # Without the stores that nothing follows: those publish at once, which then serves the ones before them.
        waiting = {va for va in sites if start <= va < end and always_publishes(va, start, end, set())}
        while True:
            bad = {va for va in waiting if not always_publishes(va, start, end, waiting)}
            if not bad:
                break
            waiting -= bad
        grouped |= waiting
    if len(ends) != 1:
        raise Fail(f"{len(ends)} calls to RelocateFromDesc, expected 1")
    return grouped


EXPECTED_CALLS = 94  # 100 in the library, 6 in functions the linker leaves out (wasm tests, unused helpers)


def disassemble(data, funcs, to_off):
    """{va: (mnemonic, [operands], branch target or None)} of all functions, in one objdump run each 64 functions."""
    out = {}
    with tempfile.TemporaryDirectory() as tmp:
        for start, end in funcs.items():
            f = Path(tmp) / f"{start:x}.bin"
            f.write_bytes(data[to_off(start):to_off(end)])
            txt = subprocess.run([BIN + "objdump", "-D", "-b", "binary", "-m", "aarch64", "--no-show-raw-insn",
                                  f"--adjust-vma={start:#x}", str(f)], check=True, capture_output=True, text=True).stdout
            for line in txt.splitlines():
                m = re.match(r"\s*([0-9a-f]+):\s+(\S+)\s*(.*)$", line)
                if not m or m[2].startswith("file"):
                    continue
                args = m[3].split("//")[0].strip()
                ops = [a.strip() for a in re.findall(r"\[[^\]]*\]!?|\{[^}]*\}|[^,\[\{]+", args) if a.strip()]
                out[int(m[1], 16)] = (m[2], ops)
    return out


def canon(r):
    """x5 / w5 -> x5; q3 / d3 -> q3; None for immediates and zero registers."""
    m = re.match(r"^([xw])(\d+)$", r)
    if m:
        return "x" + m[2]
    m = re.match(r"^([bhsdqv])(\d+)", r)
    if m:
        return "q" + m[2]
    return "sp" if r in ("sp", "wsp") else None


def regs_in(op):
    return [c for c in (canon(t) for t in re.findall(r"[a-z]+\d+|sp", op)) if c]


NOT_REGS = {"lr", "x0 is address"}
NO_RETURN = {"_Z8V8_FatalPKcz", "__stack_chk_fail", "abort"}
# Checked by hand: these do not read x0 before writing it.
IGNORES_X0 = {
    "_ZN2v88internal4Heap22ClearRecordedSlotRangeEmmNS0_16SlotClearingModeE",
}


def analyse(name, names, code, start, end, delta_va, by_va, sites, redirects, report):
    # va -> registers that may hold the delta or a staging address, "x0 is address" when x0 may be more than the bare
    # delta, "lr" once x30 is restored. States only grow, so this ends.
    seen = {}
    # Start at every delta call too: some are only reached through a jump table (br), which is not followed.
    work = [(start, frozenset())] + [(va, frozenset()) for va in range(start, end, 4)
                                     if code.get(va, ("",))[0] in ("b", "bl") and int(code[va][1][0], 16) == delta_va]
    while work:
        va, state = work.pop()
        while True:
            if va >= end or va not in code:
                if state - NOT_REGS:
                    raise Fail(f"{name}: ran off the end at {va:#x}")
                break
            old = seen.get(va)
            if old is not None and state <= old:
                break
            state = state | old if old is not None else state
            seen[va] = state
            mn, ops = code[va]
            taint = state - NOT_REGS
            nxt = va + 4

            if mn == "ret":
                break
            if mn in ("br", "udf", "brk"):
                if mn == "br" and taint:
                    raise Fail(f"{name}: indirect jump with a live staging pointer at {va:#x}")
                break
            if mn in ("b", "bl"):
                target = int(ops[0], 16)
                if mn == "b" and start <= target < end:
                    va = target
                    continue
                if names.get(target) in NO_RETURN:
                    break
                live_args = {r for r in taint if re.match(r"x[0-7]$", r)}
                if target == delta_va:
                    if mn == "b":
                        raise Fail(f"{name}: tail call to horizon_jit_rw_delta")
                    state = clobber(state) | {"x0"}   # the delta
                elif "x0" in live_args and target in by_va:
                    redirects[va] = (by_va[target], mn == "bl")
                    report.append(f"{name} {va:#x} call {by_va[target]}")
                    state = clobber(state) | {"x0", "x0 is address"}
                else:
                    # A leftover bare delta in x0 (never an address by itself) is fine when the callee ignores x0.
                    stale = live_args == {"x0"} and "x0 is address" not in state and names.get(target) in IGNORES_X0
                    if live_args and not stale:
                        raise Fail(f"{name}: staging pointer in {sorted(live_args)} passed to "
                                   f"{names.get(target, hex(target))} at {va:#x}")
                    state = clobber(state)
                if mn == "b":
                    break
                va = nxt
                continue
            if mn == "blr":
                if any(re.match(r"x[0-7]$", r) for r in taint):
                    raise Fail(f"{name}: staging pointer in an indirect call at {va:#x}")
                state = clobber(state)
                va = nxt
                continue
            if mn.startswith("b.") or mn in ("cbz", "cbnz", "tbz", "tbnz"):
                work.append((int(ops[-1], 16), state))
                va = nxt
                continue

            mem = next((o for o in ops if o.startswith("[")), None)
            if mem is not None:
                addr_taint = [r for r in regs_in(mem) if r in taint]
                is_store = mn.startswith("st")
                if is_store:
                    vals = [r for o in ops[:ops.index(mem)] for r in regs_in(o)]
                    if any(v in taint for v in vals):
                        raise Fail(f"{name}: staging pointer stored to memory at {va:#x}")
                    if addr_taint:
                        if "lr" in state:
                            raise Fail(f"{name}: store after x30 was restored at {va:#x}")
                        sites[va] = (address_word(mn, ops, mem, name, va), store_size(mn, ops, name, va))
                        report.append(f"{name} {va:#x} {mn} {', '.join(ops)}")
                    if mn.startswith(("stlx", "stx")):   # status register
                        state = state - {canon(ops[0])}
                else:
                    dests = [canon(o) for o in ops[:ops.index(mem)]]
                    state = state - set(dests) - ({"x0 is address"} if "x0" in dests else set())
                    if "x30" in dests:
                        state = state | {"lr"}
                    if mn.startswith(("cas", "swp", "ldadd", "ldset", "ldclr")) and addr_taint:
                        raise Fail(f"{name}: atomic on a staging pointer at {va:#x}")
                va = nxt
                continue

            if mn not in NO_DEST and ops:
                d = canon(ops[0])
                src = {r for o in ops[1:] for r in regs_in(o)}
                if d:
                    if mn in ("movk", "bfi", "bfxil"):
                        src.add(d)
                    state = state | {d} if src & taint else state - {d}
                    if d == "x0":
                        state = state | {"x0 is address"} if src & taint else state - {"x0 is address"}
            va = nxt


def clobber(state):
    """After a call: x0-x18 and the vector registers are gone, x30 is a dead value again."""
    return frozenset(r for r in state if re.match(r"x(19|2\d)$", r))


def store_size(mn, ops, name, va):
    if mn in STORE_SIZE:
        return STORE_SIZE[mn]
    if mn in ("str", "stur", "stlr"):
        return 8 if ops[0] == "xzr" else 4 if ops[0] == "wzr" else REG_SIZE[ops[0][0]]
    if mn in ("stp", "stnp"):
        return 2 * (8 if ops[0] == "xzr" else 4 if ops[0] == "wzr" else REG_SIZE[ops[0][0]])
    raise Fail(f"{name}: unknown store {mn} at {va:#x}")


def address_word(mn, ops, mem, name, va):
    """The instruction `add x16, <address of this store>`."""
    if mem.endswith("!") or len(ops) > ops.index(mem) + 1:
        raise Fail(f"{name}: store with writeback at {va:#x}")
    parts = [p.strip() for p in mem.strip("[]").split(",")]
    base = int(parts[0][1:]) if parts[0].startswith("x") else None
    if base is None:
        raise Fail(f"{name}: store base {parts[0]} at {va:#x}")
    if len(parts) == 1:
        return 0x91000000 | base << 5 | 16
    if parts[1].startswith("#"):
        imm = int(parts[1][1:], 0)
        if -4096 < imm < 0:
            return 0xd1000000 | -imm << 10 | base << 5 | 16
        if 0 <= imm < 4096:
            return 0x91000000 | imm << 10 | base << 5 | 16
    elif parts[1].startswith("x"):
        idx, shift = int(parts[1][1:]), 0
        if len(parts) == 3:
            m = re.match(r"lsl #(\d+)$", parts[2])
            if not m:
                raise Fail(f"{name}: store index {mem} at {va:#x}")
            shift = int(m[1])
        return 0x8b000000 | idx << 16 | shift << 10 | base << 5 | 16
    raise Fail(f"{name}: store address {mem} at {va:#x}")


if __name__ == "__main__":
    try:
        sys.exit(main())
    except Fail as e:
        print(f"[jit-stores] FAILED: {e}", file=sys.stderr)
        sys.exit(1)
