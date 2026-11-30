import { log } from './log';

/**
 * The Live2D Cubism Core inside games is asm.js style code (wasm2js). Without a JIT one model update takes ~20 ms,
 * so the update function runs in a native interpreter (nxjs-switch2/source/asmjs-switch.h) on the same memory.
 * The code stays the game's own. The first updates of a model run both ways and have to match byte for byte.
 */
const ENTRY = 'csmUpdateModel';
const FACTORY_RE =
  /\bexports["']?\s*:\s*(function\s*\(\s*[A-Za-z_$][\w$]*\s*,\s*[A-Za-z_$][\w$]*\s*,\s*[A-Za-z_$][\w$]*\s*\)\s*\{)/;
const CHECKS_PER_MODEL = 2;
const MAX_CHECKED_MODELS = 24;

/** End of the block whose `{` is at `open` (index behind its `}`), or -1. The code must not contain regex literals. */
function blockEnd(code: string, open: number): number {
  const re = /["'{}]/g;
  re.lastIndex = open;
  let depth = 0;
  for (let m = re.exec(code); m; m = re.exec(code)) {
    const c = m[0];
    if (c === '{') depth++;
    else if (c === '}') {
      if (--depth === 0) return m.index + 1;
    } else {
      let i = m.index;
      do {
        i = code.indexOf(c, i + 1);
        if (i < 0) return -1;
      } while (code[i - 1] === '\\');
      re.lastIndex = i + 1;
    }
  }
  return -1;
}

/** Pass the `exports: function(env, memory, table) {...}` factory of an embedded Cubism Core to `__drAsmWrap`. */
export function wrapAsmFactory(code: string): string {
  if (!code.includes(ENTRY) || !code.includes('fround')) return code;
  const m = FACTORY_RE.exec(code);
  if (!m) return code;
  const start = m.index + m[0].length - m[1].length;
  const end = blockEnd(code, m.index + m[0].length - 1);
  if (end < 0 || !code.slice(start, end).includes(ENTRY)) return code;
  return `${code.slice(0, start)}(globalThis.__drAsmWrap||function(f){return f})(${code.slice(start, end)})${code.slice(end)}`;
}

export function installAsmNative(runtime: any): boolean {
  const native = runtime.__drNative;
  if (typeof native?.asmCompile !== 'function') return false;
  runtime.__drAsmWrap = (factory: any) => function (this: any, env: any, memory: any) {
    const exported = factory.apply(this, arguments);
    try {
      attach(native, factory, env?.memory ?? memory, exported);
    } catch (err) {
      log(`[compat] Live2D core stays in JavaScript: ${String(err)}`);
    }
    return exported;
  };
  return true;
}

function attach(native: any, factory: any, memory: any, exported: any): void {
  const original = exported?.[ENTRY];
  if (typeof original !== 'function' || !(memory?.buffer instanceof ArrayBuffer)) return;
  const t0 = performance.now();
  const id = native.asmCompile(Function.prototype.toString.call(factory), ENTRY);
  if (typeof id !== 'number') {
    log(`[compat] Live2D core stays in JavaScript: ${id}`);
    return;
  }
  log(`[compat] Live2D core: native update ready (${(performance.now() - t0).toFixed(0)}ms)`);
  const checked = new Map<number, number>();
  let copy: Uint8Array | null = null;
  const stop = (why: string) => {
    exported[ENTRY] = original;
    log(`[compat] Live2D core back to JavaScript: ${why}`);
  };
  exported[ENTRY] = function (this: any, model: number) {
    const done = checked.get(model) ?? (checked.size < MAX_CHECKED_MODELS ? 0 : CHECKS_PER_MODEL);
    if (done >= CHECKS_PER_MODEL) {
      if (native.asmCall(id, memory.buffer, model)) return undefined;
      stop('code it does not know');
      return original.apply(this, arguments);
    }
    // Native on a copy, JavaScript on the real memory: same bytes?
    const heap = new Uint8Array(memory.buffer);
    if (!copy || copy.length !== heap.length) copy = new Uint8Array(heap.length);
    copy.set(heap);
    const t1 = performance.now();
    const ok = native.asmCall(id, copy.buffer, model);
    const t2 = performance.now();
    const res = original.apply(this, arguments);
    const t3 = performance.now();
    if (!ok) stop('code it does not know');
    else if (!native.bytesEqual(copy, heap)) stop('different result');
    else {
      checked.set(model, done + 1);
      if (done + 1 === CHECKS_PER_MODEL) {
        copy = null;
        log(`[compat] Live2D native update checked: ${(t2 - t1).toFixed(1)}ms instead of ${(t3 - t2).toFixed(1)}ms`);
      }
    }
    return res;
  };
}
