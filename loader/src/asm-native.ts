import { log } from './log';

/**
 * The Live2D Cubism Core inside games is asm.js style code. Without a JIT one model update takes ~20 ms,
 * so the update function runs in a native interpreter (nxjs-switch2/source/asmjs-switch.h) on the same memory.
 * The code stays the game's own. The first updates of a model run both ways and have to match byte for byte.
 * Two builds of the core exist:
 * - newer (wasm2js): `exports: function(env, memory, table) {... return {csmUpdateModel: ...}}`
 * - older (Emscripten asm.js, "almost asm"): `var asm=function(global,env,buffer){... return {_csmUpdateModel: Ia, ...}}`
 */
const ENTRY = 'csmUpdateModel';
const OLD_ENTRY = '_csmUpdateModel';
const FACTORY_RE =
  /\bexports["']?\s*:\s*(function\s*\(\s*[A-Za-z_$][\w$]*\s*,\s*[A-Za-z_$][\w$]*\s*,\s*[A-Za-z_$][\w$]*\s*\)\s*\{)/;
const OLD_FACTORY_RE =
  /\bvar\s+asm\s*=\s*(function\s*\(\s*[A-Za-z_$][\w$]*\s*,\s*[A-Za-z_$][\w$]*\s*,\s*[A-Za-z_$][\w$]*\s*\)\s*\{\s*["'](?:almost|use) asm["'])/;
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

/** Pass the asm.js factory of an embedded Cubism Core (either build) to `__drAsmWrap`. */
export function wrapAsmFactory(code: string): string {
  if (!code.includes(ENTRY)) return code;
  const m = code.includes('fround') ? FACTORY_RE.exec(code) : null;
  const old = m ? null : OLD_FACTORY_RE.exec(code);
  const found = m ?? old;
  if (!found) return code;
  const start = found.index + found[0].length - found[1].length;
  const end = blockEnd(code, code.indexOf('{', start));
  if (end < 0 || !code.slice(start, end).includes(old ? `${OLD_ENTRY}:` : ENTRY)) return code;
  return `${code.slice(0, start)}(globalThis.__drAsmWrap||function(f){return f})(${code.slice(start, end)})${code.slice(end)}`;
}

export function installAsmNative(runtime: any): boolean {
  const native = runtime.__drNative;
  if (typeof native?.asmCompile !== 'function') return false;
  runtime.__drAsmWrap = (factory: any) => function (this: any, env: any, memory: any, buffer: any) {
    const exported = factory.apply(this, arguments);
    try {
      if (buffer instanceof ArrayBuffer) attachOld(native, factory, memory, buffer, exported);
      else attach(native, factory, env?.memory ?? memory, exported);
    } catch (err) {
      log(`[compat] Live2D core stays in JavaScript: ${String(err)}`);
    }
    return exported;
  };
  return true;
}

/**
 * The older core: the asm function gets `(global, env, buffer)`, reads `env.STACKTOP|0` and the like into its own
 * variables, and the memory can be replaced (`_emscripten_replace_memory`). The interpreter gets the numbers in the
 * text; a call while the stack is not where it started runs in JavaScript.
 */
function attachOld(native: any, factory: any, env: any, buffer: ArrayBuffer, exported: any): void {
  let source = Function.prototype.toString.call(factory);
  const envName = /^function\s*\(\s*[\w$]+\s*,\s*([\w$]+)/.exec(source)?.[1];
  if (!envName || !env) return;
  source = source.replace(new RegExp(`\\b${envName.replace(/\$/g, '\\$')}\\.([A-Za-z_$][\\w$]*)\\|0`, 'g'), (all, name) =>
    typeof env[name] === 'number' ? String(env[name] | 0) : all);
  const memory = { buffer };
  const replace = exported?._emscripten_replace_memory;
  if (typeof replace === 'function') {
    exported._emscripten_replace_memory = function (this: any, next: ArrayBuffer) {
      const ok = replace.apply(this, arguments);
      if (ok) memory.buffer = next;
      return ok;
    };
  }
  const stackTop = typeof env.STACKTOP === 'number' ? env.STACKTOP | 0 : null;
  const stackSave = exported?.stackSave;
  const ready = stackTop === null || typeof stackSave !== 'function' ? undefined : () => (stackSave() | 0) === stackTop;
  attach(native, null, memory, exported, OLD_ENTRY, source, ready);
}

function attach(
  native: any, factory: any, memory: any, exported: any,
  entry = ENTRY, source?: string, ready?: () => boolean,
): void {
  const original = exported?.[entry];
  if (typeof original !== 'function' || !(memory?.buffer instanceof ArrayBuffer)) return;
  const t0 = performance.now();
  const id = native.asmCompile(source ?? Function.prototype.toString.call(factory), entry);
  if (typeof id !== 'number') {
    log(`[compat] Live2D core stays in JavaScript: ${id}`);
    return;
  }
  log(`[compat] Live2D core: native update ready (${(performance.now() - t0).toFixed(0)}ms)`);
  const checked = new Map<number, number>();
  let copy: Uint8Array | null = null;
  let stopped = false;
  const stop = (why: string) => {
    stopped = true;
    exported[entry] = original;
    log(`[compat] Live2D core back to JavaScript: ${why}`);
  };
  exported[entry] = function (this: any, model: number) {
    if (stopped || (ready && !ready())) return original.apply(this, arguments);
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
