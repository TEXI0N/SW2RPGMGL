#!/usr/bin/env python3
"""
Woditor (DxLib) copies memory with its own functions, one byte at a time: files, pictures and sound all go through them
(a 384 x 24000 map picture: about a third of its loading time). The two functions, a forward copy and a memmove, are
found by their exact code and use the host's memory copy instead. A forward copy whose target starts inside its source
repeats bytes on purpose: that case keeps the loop.

Idempotent. Usage: patch-wasm2c-memcopy.py <folder with woditor_wasm_*.c>
"""
import glob
import re
import sys

COPY = ("FUNC_PROLOGUE; u32 var_i0, var_i1, var_i2; var_i0 = instance->w2c_g0; var_i1 = 16u; var_i0 -= var_i1; var_l3 = var_i0; "
        "var_i1 = var_p0; i32_store(&instance->w2c_memory, (u64)(var_i0) + 12, var_i1); var_i0 = var_l3; var_i1 = var_p1; "
        "i32_store(&instance->w2c_memory, (u64)(var_i0) + 8, var_i1); var_i0 = var_l3; var_i1 = var_p2; "
        "i32_store(&instance->w2c_memory, (u64)(var_i0) + 4, var_i1); var_i0 = var_l3; "
        "var_i0 = i32_load(&instance->w2c_memory, (u64)(var_i0) + 4u); if (var_i0) { var_L1: var_i0 = var_l3; "
        "var_i0 = i32_load(&instance->w2c_memory, (u64)(var_i0) + 12u); var_i1 = var_l3; "
        "var_i1 = i32_load(&instance->w2c_memory, (u64)(var_i1) + 8u); var_i1 = i32_load8_u(&instance->w2c_memory, (u64)(var_i1)); "
        "i32_store8(&instance->w2c_memory, (u64)(var_i0), var_i1);")
MOVE = ("FUNC_PROLOGUE; u32 var_i0, var_i1, var_i2; var_i0 = var_p2; var_i0 = !(var_i0); if (var_i0) {goto var_B0;} var_i0 = var_p0; "
        "var_i1 = var_p1; var_i0 = var_i0 < var_i1; if (var_i0) { var_L2: var_i0 = var_p0; var_i1 = var_p1; "
        "var_i1 = i32_load8_u(&instance->w2c_memory, (u64)(var_i1)); i32_store8(&instance->w2c_memory, (u64)(var_i0), var_i1);")
NATIVE = "memory_copy(&instance->w2c_memory, &instance->w2c_memory, var_p0, var_p1, var_p2);"
MARK = "/* [sw2-memcopy] */"
HEAD = re.compile(r"^void w2c_woditor_f\d+\(w2c_woditor\* instance, u32 var_p0, u32 var_p1, u32 var_p2\) \{$", re.M)

done = 0
for path in sorted(glob.glob(sys.argv[1] + "/woditor_wasm_*.c")):
    src = open(path, encoding="utf-8").read()
    out, last = [], 0
    for m in HEAD.finditer(src):
        end = src.index("\n}\n", m.end())
        body = src[m.end():end]
        if len(body) > 4000:
            continue
        if MARK in body:
            done += 1
            continue
        flat = " ".join(body.split())
        if COPY in flat:
            fast = f"\n  {MARK}\n  if (var_p0 - var_p1 >= var_p2) {{\n    {NATIVE}\n    return;\n  }}"
        elif MOVE in flat:
            fast = f"\n  {MARK}\n  {NATIVE}\n  return;"
        else:
            continue
        out += [src[last:m.end()], fast]
        last = m.end()
        done += 1
        print(f"[patched] {path.rsplit('/', 1)[-1]}: {m.group(0).split('(')[0]}")
    if out:
        open(path, "w", encoding="utf-8", newline="\n").write("".join(out) + src[last:])
if done != 2:
    sys.exit(f"[patch-wasm2c-memcopy] ERROR: {done} of 2 copy functions found in {sys.argv[1]}")
print("[patch-wasm2c-memcopy] ok")
