/**
 * zlib through the runtime (__drNative.zlibInflate / zlibDeflate, nxjs-switch2/source/pixels-switch.cc).
 * Synchronous, unlike CompressionStream; the JavaScript inflaters (pako, node-compat's own) are slow without a
 * JIT. Each returns null when the helper is missing or the data is not a complete stream: callers then use
 * their JavaScript path.
 */
export type ZlibMode = 'zlib' | 'raw' | 'gzip' | 'auto';
const MODES: Record<ZlibMode, number> = { zlib: 0, raw: 1, gzip: 2, auto: 3 };

function native(): any {
  return (globalThis as any).__drNative;
}

export function hasNativeZlib(): boolean {
  const n = native();
  return typeof n?.zlibInflate === 'function' && typeof n?.zlibDeflate === 'function';
}

function asBytes(data: ArrayBuffer | ArrayBufferView): Uint8Array {
  return data instanceof Uint8Array ? data
    : ArrayBuffer.isView(data) ? new Uint8Array(data.buffer, data.byteOffset, data.byteLength)
      : new Uint8Array(data);
}

export function nativeInflate(data: ArrayBuffer | ArrayBufferView, mode: ZlibMode = 'auto'): Uint8Array | null {
  const fn = native()?.zlibInflate;
  if (typeof fn !== 'function') return null;
  try {
    const out = fn(asBytes(data), MODES[mode]);
    return out instanceof Uint8Array ? out : null;
  } catch {
    return null;
  }
}

export function nativeDeflate(data: ArrayBuffer | ArrayBufferView, level = 6, mode: Exclude<ZlibMode, 'auto'> = 'zlib'): Uint8Array | null {
  const fn = native()?.zlibDeflate;
  if (typeof fn !== 'function') return null;
  try {
    const out = fn(asBytes(data), level, MODES[mode]);
    return out instanceof Uint8Array ? out : null;
  } catch {
    return null;
  }
}
