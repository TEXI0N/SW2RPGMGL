/**
 * Minimal, safe Node.js / NW.js compatibility shim for RPG Maker MV plugins:
 *   - path, fs, nw.gui, child_process, process, Buffer
 *   - Confines all plugin file writes safely inside the active game's directory & save folder.
 */
import { nativeDeflate, nativeInflate } from './native-zlib';
import { ensureDir, log, type SwitchApi } from './log';

const S_IFDIR = 0o040000;
const S_IFREG = 0o100000;

export function encodeUtf8Safe(str: string): Uint8Array {
  if (!str) return new Uint8Array(0);
  const len = str.length;
  if (len >= 64) {
    const native = (globalThis as any).__drNative?.encodeUtf8;
    if (typeof native === 'function') {
      try {
        const res = native(str);
        if (res instanceof Uint8Array) return res;
      } catch { /* fall back to JS */ }
    }
  }
  // Worst-case UTF-8 is 3 bytes per UTF-16 code unit (surrogate pairs use 2 units -> 4 bytes <= 6).
  // Note: nx.js's built-in TextEncoder only allocates 1.5x `len` and silently truncates binary strings
  // (such as RPG Maker MZ's `pako.deflate(..., { to: 'string' })` .rmmzsave streams)!
  const target = new Uint8Array(len * 3);
  let at = 0;
  for (let pos = 0; pos < len; ) {
    let value = str.charCodeAt(pos++);
    if (value >= 0xd800 && value <= 0xdbff) {
      if (pos < len) {
        const extra = str.charCodeAt(pos);
        if ((extra & 0xfc00) === 0xdc00) {
          pos++;
          value = ((value & 0x3ff) << 10) + (extra & 0x3ff) + 0x10000;
        } else {
          value = 0xfffd;
        }
      } else {
        value = 0xfffd;
      }
    } else if (value >= 0xdc00 && value <= 0xdfff) {
      value = 0xfffd;
    }

    if ((value & 0xffffff80) === 0) {
      target[at++] = value;
    } else if ((value & 0xfffff800) === 0) {
      target[at++] = ((value >>> 6) & 0x1f) | 0xc0;
      target[at++] = (value & 0x3f) | 0x80;
    } else if ((value & 0xffff0000) === 0) {
      target[at++] = ((value >>> 12) & 0x0f) | 0xe0;
      target[at++] = ((value >>> 6) & 0x3f) | 0x80;
      target[at++] = (value & 0x3f) | 0x80;
    } else {
      target[at++] = ((value >>> 18) & 0x07) | 0xf0;
      target[at++] = ((value >>> 12) & 0x3f) | 0x80;
      target[at++] = ((value >>> 6) & 0x3f) | 0x80;
      target[at++] = (value & 0x3f) | 0x80;
    }
  }
  return target.slice(0, at);
}

export function decodeUtf8Safe(bytes: Uint8Array, stripBom = false): string {
  if (!bytes || bytes.length === 0) return '';
  const len = bytes.length;
  const CHUNK = 8192;
  const pending = new Uint16Array(CHUNK);
  let pendingIdx = 0;
  let out = '';
  let i = 0;
  if (stripBom && len >= 3 && bytes[0] === 0xef && bytes[1] === 0xbb && bytes[2] === 0xbf) {
    i = 3;
  }
  // Same result natively (nxjs-switch2/source/utf8-switch.h): the loop below takes seconds for a game's
  // database files without a JIT.
  if (len >= 64) {
    const native = (globalThis as any).__drNative?.decodeUtf8;
    if (typeof native === 'function') {
      try {
        const text = native(bytes, i);
        if (typeof text === 'string') return text;
      } catch { /* use the JavaScript decoder */ }
    }
  }
  while (i < len) {
    if (pendingIdx >= CHUNK - 2) {
      out += String.fromCharCode.apply(null, pending.subarray(0, pendingIdx) as unknown as number[]);
      pendingIdx = 0;
    }
    const b1 = bytes[i++];
    if ((b1 & 0x80) === 0) {
      pending[pendingIdx++] = b1;
    } else if ((b1 & 0xe0) === 0xc0) {
      const b2 = bytes[i++];
      if (b2 === undefined || (b2 & 0xc0) !== 0x80) {
        pending[pendingIdx++] = 0xfffd;
        if (b2 !== undefined) i--;
      } else {
        pending[pendingIdx++] = ((b1 & 0x1f) << 6) | (b2 & 0x3f);
      }
    } else if ((b1 & 0xf0) === 0xe0) {
      const b2 = bytes[i++];
      if (b2 === undefined || (b2 & 0xc0) !== 0x80) {
        pending[pendingIdx++] = 0xfffd;
        if (b2 !== undefined) i--;
      } else {
        const b3 = bytes[i++];
        if (b3 === undefined || (b3 & 0xc0) !== 0x80) {
          pending[pendingIdx++] = 0xfffd;
          if (b3 !== undefined) i--;
        } else {
          pending[pendingIdx++] = ((b1 & 0x0f) << 12) | ((b2 & 0x3f) << 6) | (b3 & 0x3f);
        }
      }
    } else if ((b1 & 0xf8) === 0xf0) {
      const b2 = bytes[i++];
      if (b2 === undefined || (b2 & 0xc0) !== 0x80) {
        pending[pendingIdx++] = 0xfffd;
        if (b2 !== undefined) i--;
      } else {
        const b3 = bytes[i++];
        if (b3 === undefined || (b3 & 0xc0) !== 0x80) {
          pending[pendingIdx++] = 0xfffd;
          if (b3 !== undefined) i--;
        } else {
          const b4 = bytes[i++];
          if (b4 === undefined || (b4 & 0xc0) !== 0x80) {
            pending[pendingIdx++] = 0xfffd;
            if (b4 !== undefined) i--;
          } else {
            let cp = ((b1 & 0x07) << 18) | ((b2 & 0x3f) << 12) | ((b3 & 0x3f) << 6) | (b4 & 0x3f);
            if (cp > 0xffff) {
              cp -= 0x10000;
              pending[pendingIdx++] = ((cp >>> 10) & 0x3ff) | 0xd800;
              pending[pendingIdx++] = 0xdc00 | (cp & 0x3ff);
            } else {
              pending[pendingIdx++] = cp;
            }
          }
        }
      }
    } else {
      pending[pendingIdx++] = 0xfffd;
    }
  }
  if (pendingIdx > 0) {
    out += String.fromCharCode.apply(null, pending.subarray(0, pendingIdx) as unknown as number[]);
  }
  return out;
}

function encodeUtf8(str: string): Uint8Array {
  return encodeUtf8Safe(str);
}

function decodeUtf8(bytes: Uint8Array): string {
  return decodeUtf8Safe(bytes, false);
}

function decodeBase64(b64: string): Uint8Array {
  if (b64.length >= 64) {
    const native = (globalThis as any).__drNative?.decodeBase64;
    if (typeof native === 'function') {
      try {
        const res = native(b64);
        if (res instanceof Uint8Array) return res;
      } catch { /* fall back to JS */ }
    }
  }
  const chars = 'ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789+/';
  const clean = b64.replace(/[^A-Za-z0-9+/]/g, '');
  const out: number[] = [];
  for (let i = 0; i < clean.length; i += 4) {
    const a = chars.indexOf(clean[i]);
    const b = chars.indexOf(clean[i + 1] ?? '=');
    const c = chars.indexOf(clean[i + 2] ?? '=');
    const d = chars.indexOf(clean[i + 3] ?? '=');
    out.push((a << 2) | (b >> 4));
    if (c >= 0 && clean[i + 2] !== '=') out.push(((b & 15) << 4) | (c >> 2));
    if (d >= 0 && clean[i + 3] !== '=') out.push(((c & 3) << 6) | d);
  }
  return new Uint8Array(out);
}

export function encodeBase64Bytes(bytes: Uint8Array): string {
  if (bytes.length >= 64) {
    const native = (globalThis as any).__drNative?.encodeBase64;
    if (typeof native === 'function') {
      try {
        const res = native(bytes);
        if (typeof res === 'string') return res;
      } catch { /* fall back to JS */ }
    }
  }
  const chars = 'ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789+/';
  let out = '';
  for (let i = 0; i < bytes.length; i += 3) {
    const a = bytes[i] ?? 0;
    const b = i + 1 < bytes.length ? bytes[i + 1] : -1;
    const c = i + 2 < bytes.length ? bytes[i + 2] : -1;
    out += chars[a >> 2];
    out += chars[((a & 3) << 4) | (b >= 0 ? b >> 4 : 0)];
    out += b < 0 ? '=' : chars[((b & 15) << 2) | (c >= 0 ? c >> 6 : 0)];
    out += c < 0 ? '=' : chars[c & 63];
  }
  return out;
}

export function decodeBase64Bytes(b64: string): Uint8Array {
  return decodeBase64(b64);
}

function encodeHex(bytes: Uint8Array): string {
  let out = '';
  for (let i = 0; i < bytes.length; i++) {
    const b = bytes[i];
    out += (b < 16 ? '0' : '') + b.toString(16);
  }
  return out;
}

function decodeHex(hex: string): Uint8Array {
  const clean = hex.replace(/[^0-9a-fA-F]/g, '');
  const len = clean.length >>> 1;
  const out = new Uint8Array(len);
  for (let i = 0; i < len; i++) {
    out[i] = parseInt(clean.slice(i * 2, i * 2 + 2), 16) || 0;
  }
  return out;
}

function encodeLatin1(str: string): Uint8Array {
  if (str.length >= 64) {
    const fn = (globalThis as any).__drNative?.binaryStringToBytes;
    if (typeof fn === 'function') {
      try {
        const res = fn(str);
        if (res instanceof Uint8Array) return res;
      } catch { /* fall back */ }
    }
  }
  const out = new Uint8Array(str.length);
  for (let i = 0; i < str.length; i++) out[i] = str.charCodeAt(i) & 0xff;
  return out;
}

function decodeLatin1(bytes: Uint8Array): string {
  if (bytes.length >= 64) {
    const fn = (globalThis as any).__drNative?.bytesToBinaryString;
    if (typeof fn === 'function') {
      try {
        const res = fn(bytes);
        if (typeof res === 'string') return res;
      } catch { /* fall back */ }
    }
  }
  let out = '';
  for (let i = 0; i < bytes.length; i += 8192) {
    const end = Math.min(bytes.length, i + 8192);
    const chunk: number[] = [];
    for (let j = i; j < end; j++) chunk.push(bytes[j]);
    out += String.fromCharCode.apply(null, chunk);
  }
  return out;
}

function isRawArrayBuffer(x: unknown): x is ArrayBuffer {
  return x instanceof ArrayBuffer || Object.prototype.toString.call(x) === '[object ArrayBuffer]';
}

export class MiniBuffer extends Uint8Array {
  constructor(arg: any, encodingOrOffset?: string | number, length?: number) {
    if (typeof arg === 'string') {
      const enc = (typeof encodingOrOffset === 'string' ? encodingOrOffset : 'utf8').toLowerCase();
      if (enc === 'base64') super(decodeBase64(arg));
      else if (enc === 'hex') super(decodeHex(arg));
      else if (enc === 'latin1' || enc === 'binary' || enc === 'ascii') super(encodeLatin1(arg));
      else super(encodeUtf8(arg));
    } else if (typeof arg === 'number') {
      super(Math.max(0, arg | 0));
    } else if (isRawArrayBuffer(arg)) {
      if (typeof encodingOrOffset === 'number') {
        if (typeof length === 'number') super(arg, encodingOrOffset, length);
        else super(arg, encodingOrOffset);
      } else {
        // Zero-copy view over raw ArrayBuffer (matches Node Buffer.from(arrayBuffer))
        super(arg, 0, arg.byteLength);
      }
    } else if (ArrayBuffer.isView(arg)) {
      super(new Uint8Array(arg.buffer, arg.byteOffset, arg.byteLength));
    } else if (Array.isArray(arg)) {
      super(arg);
    } else {
      super(0);
    }
  }
  static override from(val: any, encOrMap?: any, _thisArg?: any): MiniBuffer {
    if (typeof val === 'number') {
      return new MiniBuffer(0);
    }
    return new MiniBuffer(val, typeof encOrMap === 'string' ? encOrMap : undefined);
  }
  static alloc(size: number, fill = 0): MiniBuffer {
    const b = new MiniBuffer(size);
    if (fill) b.fill(fill & 0xff);
    return b;
  }
  static allocUnsafe(size: number): MiniBuffer {
    return new MiniBuffer(size);
  }
  static isBuffer(x: unknown): x is MiniBuffer {
    return x instanceof MiniBuffer || x instanceof Uint8Array;
  }
  static concat(list: ArrayLike<Uint8Array | ArrayBufferView>, totalLength?: number): MiniBuffer {
    let total = 0;
    let nonEmptyCount = 0;
    let singleItem: any = null;
    if (typeof totalLength === 'number') {
      total = Math.max(0, totalLength | 0);
    } else {
      for (let i = 0; i < list.length; i++) {
        const bl = list[i]?.byteLength ?? 0;
        if (bl > 0) {
          total += bl;
          nonEmptyCount++;
          singleItem = list[i];
        }
      }
      // Zero-copy fast-path for `Buffer.concat([decipher.update(buf), decipher.final()])` where final() is empty
      if (nonEmptyCount === 1 && singleItem instanceof MiniBuffer && singleItem.byteLength === total) {
        return singleItem;
      }
    }
    const out = new MiniBuffer(total);
    let offset = 0;
    for (let i = 0; i < list.length && offset < total; i++) {
      const item = list[i];
      if (!item || item.byteLength === 0) continue;
      const u = item instanceof Uint8Array
        ? item
        : new Uint8Array(item.buffer, item.byteOffset || 0, item.byteLength);
      const take = Math.min(u.byteLength, total - offset);
      out.set(u.subarray(0, take), offset);
      offset += take;
    }
    return out;
  }
  static byteLength(str: string | Uint8Array, encoding = 'utf8'): number {
    if (typeof str !== 'string') return str.byteLength;
    return MiniBuffer.from(str, encoding).byteLength;
  }
  equals(other: Uint8Array): boolean {
    if (!other || this.byteLength !== other.byteLength) return false;
    if (this.byteLength >= 32) {
      const native = (globalThis as any).__drNative?.bytesEqual;
      if (typeof native === 'function') {
        try { return Boolean(native(this, other)); } catch { /* fall back to JS */ }
      }
    }
    for (let i = 0; i < this.byteLength; i++) {
      if (this[i] !== other[i]) return false;
    }
    return true;
  }
  override subarray(start?: number, end?: number): MiniBuffer {
    const sub = Uint8Array.prototype.subarray.call(this, start, end);
    Object.setPrototypeOf(sub, MiniBuffer.prototype);
    return sub as MiniBuffer;
  }
  override slice(start?: number, end?: number): MiniBuffer {
    // Node.js Buffer.prototype.slice returns a zero-copy view sharing memory (unlike Uint8Array.prototype.slice)
    return this.subarray(start, end);
  }
  override toString(encoding = 'utf8', start = 0, end = this.byteLength): string {
    const sub = (start === 0 && end === this.byteLength) ? this : this.subarray(start, end);
    const enc = String(encoding || 'utf8').toLowerCase();
    if (enc === 'base64') return encodeBase64Bytes(sub);
    if (enc === 'hex') return encodeHex(sub);
    if (enc === 'latin1' || enc === 'binary' || enc === 'ascii') return decodeLatin1(sub);
    return decodeUtf8(sub);
  }
}

function toBytes(data: string | Uint8Array | ArrayBuffer, encoding = 'utf8'): Uint8Array {
  if (typeof data === 'string') return MiniBuffer.from(data, encoding);
  if (data instanceof Uint8Array) return data;
  if (ArrayBuffer.isView(data)) return new Uint8Array(data.buffer, data.byteOffset, data.byteLength);
  if (isRawArrayBuffer(data)) return new Uint8Array(data);
  return new Uint8Array(0);
}

// ============================================================================
// Pure-TS SHA-256 & AES-CTR/CBC (for Coffin SHA-256 asset hashing & OMORI AES-256-CTR)
// ============================================================================
const SHA256_K = new Uint32Array([
  0x428a2f98, 0x71374491, 0xb5c0fbcf, 0xe9b5dba5, 0x3956c25b, 0x59f111f1, 0x923f82a4, 0xab1c5ed5,
  0xd807aa98, 0x12835b01, 0x243185be, 0x550c7dc3, 0x72be5d74, 0x80deb1fe, 0x9bdc06a7, 0xc19bf174,
  0xe49b69c1, 0xefbe4786, 0x0fc19dc6, 0x240ca1cc, 0x2de92c6f, 0x4a7484aa, 0x5cb0a9dc, 0x76f988da,
  0x983e5152, 0xa831c66d, 0xb00327c8, 0xbf597fc7, 0xc6e00bf3, 0xd5a79147, 0x06ca6351, 0x14292967,
  0x27b70a85, 0x2e1b2138, 0x4d2c6dfc, 0x53380d13, 0x650a7354, 0x766a0abb, 0x81c2c92e, 0x92722c85,
  0xa2bfe8a1, 0xa81a664b, 0xc24b8b70, 0xc76c51a3, 0xd192e819, 0xd6990624, 0xf40e3585, 0x106aa070,
  0x19a4c116, 0x1e376c08, 0x2748774c, 0x34b0bcb5, 0x391c0cb3, 0x4ed8aa4a, 0x5b9cca4f, 0x682e6ff3,
  0x748f82ee, 0x78a5636f, 0x84c87814, 0x8cc70208, 0x90befffa, 0xa4506ceb, 0xbef9a3f7, 0xc67178f2,
]);

// The same code natively (nxjs-switch2/source/crypto-switch.h): without a JIT the JavaScript below needs some 2 s
// per MiB on the Switch (OMORI's start and map changes). Used only if it gives the standard's own example results.
let nativeCryptoOf: any = null;
let nativeCryptoOk = false;
function nativeCrypto(): any {
  const native = (globalThis as any).__drNative;
  if (!native || typeof native.aesBlocks !== 'function') return null;
  if (nativeCryptoOf !== native) {
    nativeCryptoOf = native;
    nativeCryptoOk = false;
    try {
      const bytes = (hex: string): Uint8Array => Uint8Array.from(hex.match(/../g)!, (h) => parseInt(h, 16));
      const same = (a: Uint8Array, hex: string): boolean => bytes(hex).every((b, i) => a[i] === b);
      const key = aesExpandEncKey(Uint8Array.from({ length: 32 }, (_, i) => i));
      const block = new Uint8Array(16);
      const sha = new Uint8Array(32);
      const hash = new Uint8Array(16);
      nativeCryptoOk = native.aesBlocks(0, key, bytes('00112233445566778899aabbccddeeff'), block, 0, block, 0, 1) &&
        same(block, '8ea2b7ca516745bfeafc49904b496089') &&
        native.sha256(bytes('616263'), sha) &&
        same(sha, 'ba7816bf8f01cfea414140de5dae2223b00361a396177a9cb410ff61f20015ad') &&
        native.ghash(hash, bytes('66e94bd4ef8a2c3b884cfa59ca342b2e'), bytes('0388dace60b6a392f328c2b971b2fe78')) &&
        same(hash, '5e2ec746917062882c85b0685353deb7');
      if (nativeCryptoOk) log('[node-compat] native C++ AES / SHA-256 enabled');
      else log('[node-compat] native AES / SHA-256 gave wrong results: JavaScript is used');
    } catch (err) {
      log(`[node-compat] native AES / SHA-256 failed: ${String(err)}`);
    }
  }
  return nativeCryptoOk ? native : null;
}

export function sha256Bytes(msg: Uint8Array): MiniBuffer {
  const native = msg.length >= 64 ? nativeCrypto() : null;
  if (native) {
    const digest = new MiniBuffer(32);
    if (native.sha256(msg, digest)) return digest;
  }
  let h0 = 0x6a09e667, h1 = 0xbb67ae85, h2 = 0x3c6ef372, h3 = 0xa54ff53a;
  let h4 = 0x510e527f, h5 = 0x9b05688c, h6 = 0x1f83d9ab, h7 = 0x5be0cd19;
  const len = msg.length;
  const bitLenHi = Math.floor((len * 8) / 0x100000000) >>> 0;
  const bitLenLo = (len * 8) >>> 0;
  const padLen = ((len + 9 + 63) & ~63);
  const padded = new Uint8Array(padLen);
  padded.set(msg);
  padded[len] = 0x80;
  const dv = new DataView(padded.buffer);
  dv.setUint32(padLen - 8, bitLenHi, false);
  dv.setUint32(padLen - 4, bitLenLo, false);
  const w = new Uint32Array(64);
  for (let off = 0; off < padLen; off += 64) {
    for (let i = 0; i < 16; i++) w[i] = dv.getUint32(off + i * 4, false);
    for (let i = 16; i < 64; i++) {
      const v15 = w[i - 15], v2 = w[i - 2];
      const s0 = ((v15 >>> 7) | (v15 << 25)) ^ ((v15 >>> 18) | (v15 << 14)) ^ (v15 >>> 3);
      const s1 = ((v2 >>> 17) | (v2 << 15)) ^ ((v2 >>> 19) | (v2 << 13)) ^ (v2 >>> 10);
      w[i] = (w[i - 16] + s0 + w[i - 7] + s1) >>> 0;
    }
    let a = h0, b = h1, c = h2, d = h3, e = h4, f = h5, g = h6, h = h7;
    for (let i = 0; i < 64; i++) {
      const S1 = ((e >>> 6) | (e << 26)) ^ ((e >>> 11) | (e << 21)) ^ ((e >>> 25) | (e << 7));
      const ch = (e & f) ^ (~e & g);
      const temp1 = (h + S1 + ch + SHA256_K[i] + w[i]) >>> 0;
      const S0 = ((a >>> 2) | (a << 30)) ^ ((a >>> 13) | (a << 19)) ^ ((a >>> 22) | (a << 10));
      const maj = (a & b) ^ (a & c) ^ (b & c);
      const temp2 = (S0 + maj) >>> 0;
      h = g; g = f; f = e; e = (d + temp1) >>> 0;
      d = c; c = b; b = a; a = (temp1 + temp2) >>> 0;
    }
    h0 = (h0 + a) >>> 0; h1 = (h1 + b) >>> 0; h2 = (h2 + c) >>> 0; h3 = (h3 + d) >>> 0;
    h4 = (h4 + e) >>> 0; h5 = (h5 + f) >>> 0; h6 = (h6 + g) >>> 0; h7 = (h7 + h) >>> 0;
  }
  const out = new MiniBuffer(32);
  const odv = new DataView(out.buffer, out.byteOffset, 32);
  odv.setUint32(0, h0, false); odv.setUint32(4, h1, false);
  odv.setUint32(8, h2, false); odv.setUint32(12, h3, false);
  odv.setUint32(16, h4, false); odv.setUint32(20, h5, false);
  odv.setUint32(24, h6, false); odv.setUint32(28, h7, false);
  return out;
}

// Precomputed AES S-box & T-tables for fast pure-JS AES-128/192/256-CTR (used by OMORI .OMORI/.KEL/.PLUTO/.AUBREY/.HERO)
let aesInitDone = false;
const AES_SBOX = new Uint8Array(256);
const AES_RCON = new Uint32Array(11);
const AES_TE0 = new Uint32Array(256);
const AES_TE1 = new Uint32Array(256);
const AES_TE2 = new Uint32Array(256);
const AES_TE3 = new Uint32Array(256);

function initAesTables(): void {
  if (aesInitDone) return;
  aesInitDone = true;
  const exp = new Uint8Array(512);
  const logTbl = new Uint8Array(256);
  let p = 1;
  for (let i = 0; i < 255; i++) {
    exp[i] = exp[i + 255] = p;
    logTbl[p] = i;
    p ^= (p << 1) ^ ((p & 0x80) ? 0x11b : 0);
  }
  for (let i = 0; i < 256; i++) {
    const inv = i === 0 ? 0 : exp[255 - logTbl[i]];
    let s = inv ^ (inv << 1) ^ (inv << 2) ^ (inv << 3) ^ (inv << 4);
    s = ((s >>> 8) ^ (s & 0xff) ^ 0x63) & 0xff;
    AES_SBOX[i] = s;
    const s2 = (s << 1) ^ ((s & 0x80) ? 0x11b : 0);
    const s3 = s2 ^ s;
    const te0 = ((s2 << 24) | (s << 16) | (s << 8) | s3) >>> 0;
    AES_TE0[i] = te0;
    AES_TE1[i] = ((te0 >>> 8) | (te0 << 24)) >>> 0;
    AES_TE2[i] = ((te0 >>> 16) | (te0 << 16)) >>> 0;
    AES_TE3[i] = ((te0 >>> 24) | (te0 << 8)) >>> 0;
  }
  let r = 1;
  for (let i = 1; i <= 10; i++) {
    AES_RCON[i] = (r << 24) >>> 0;
    r = (r << 1) ^ ((r & 0x80) ? 0x11b : 0);
  }
}

function aesExpandEncKey(key: Uint8Array): Uint32Array {
  initAesTables();
  const nk = key.length >>> 2;
  if (nk !== 4 && nk !== 6 && nk !== 8) {
    throw new Error(`Invalid AES key length: ${key.length} bytes`);
  }
  const nr = nk + 6;
  const totalWords = 4 * (nr + 1);
  const rk = new Uint32Array(totalWords);
  for (let i = 0; i < nk; i++) {
    rk[i] = ((key[i * 4] << 24) | (key[i * 4 + 1] << 16) | (key[i * 4 + 2] << 8) | key[i * 4 + 3]) >>> 0;
  }
  for (let i = nk; i < totalWords; i++) {
    let temp = rk[i - 1];
    if (i % nk === 0) {
      temp = (
        (AES_SBOX[(temp >>> 16) & 0xff] << 24) |
        (AES_SBOX[(temp >>> 8) & 0xff] << 16) |
        (AES_SBOX[temp & 0xff] << 8) |
        AES_SBOX[(temp >>> 24) & 0xff]
      ) ^ AES_RCON[(i / nk) | 0];
    } else if (nk > 6 && i % nk === 4) {
      temp = (
        (AES_SBOX[(temp >>> 24) & 0xff] << 24) |
        (AES_SBOX[(temp >>> 16) & 0xff] << 16) |
        (AES_SBOX[(temp >>> 8) & 0xff] << 8) |
        AES_SBOX[temp & 0xff]
      ) >>> 0;
    }
    rk[i] = (rk[i - nk] ^ temp) >>> 0;
  }
  return rk;
}

function aesEncryptBlock(rk: Uint32Array, block: Uint8Array, out: Uint8Array): void {
  const nr = (rk.length >>> 2) - 1;
  let s0 = (((block[0] << 24) | (block[1] << 16) | (block[2] << 8) | block[3]) ^ rk[0]) >>> 0;
  let s1 = (((block[4] << 24) | (block[5] << 16) | (block[6] << 8) | block[7]) ^ rk[1]) >>> 0;
  let s2 = (((block[8] << 24) | (block[9] << 16) | (block[10] << 8) | block[11]) ^ rk[2]) >>> 0;
  let s3 = (((block[12] << 24) | (block[13] << 16) | (block[14] << 8) | block[15]) ^ rk[3]) >>> 0;
  let rOff = 4;
  for (let round = 1; round < nr; round++) {
    const t0 = (AES_TE0[s0 >>> 24] ^ AES_TE1[(s1 >>> 16) & 0xff] ^ AES_TE2[(s2 >>> 8) & 0xff] ^ AES_TE3[s3 & 0xff] ^ rk[rOff]) >>> 0;
    const t1 = (AES_TE0[s1 >>> 24] ^ AES_TE1[(s2 >>> 16) & 0xff] ^ AES_TE2[(s3 >>> 8) & 0xff] ^ AES_TE3[s0 & 0xff] ^ rk[rOff + 1]) >>> 0;
    const t2 = (AES_TE0[s2 >>> 24] ^ AES_TE1[(s3 >>> 16) & 0xff] ^ AES_TE2[(s0 >>> 8) & 0xff] ^ AES_TE3[s1 & 0xff] ^ rk[rOff + 2]) >>> 0;
    const t3 = (AES_TE0[s3 >>> 24] ^ AES_TE1[(s0 >>> 16) & 0xff] ^ AES_TE2[(s1 >>> 8) & 0xff] ^ AES_TE3[s2 & 0xff] ^ rk[rOff + 3]) >>> 0;
    s0 = t0; s1 = t1; s2 = t2; s3 = t3;
    rOff += 4;
  }
  const o0 = ((AES_SBOX[s0 >>> 24] << 24) | (AES_SBOX[(s1 >>> 16) & 0xff] << 16) | (AES_SBOX[(s2 >>> 8) & 0xff] << 8) | AES_SBOX[s3 & 0xff]) ^ rk[rOff];
  const o1 = ((AES_SBOX[s1 >>> 24] << 24) | (AES_SBOX[(s2 >>> 16) & 0xff] << 16) | (AES_SBOX[(s3 >>> 8) & 0xff] << 8) | AES_SBOX[s0 & 0xff]) ^ rk[rOff + 1];
  const o2 = ((AES_SBOX[s2 >>> 24] << 24) | (AES_SBOX[(s3 >>> 16) & 0xff] << 16) | (AES_SBOX[(s0 >>> 8) & 0xff] << 8) | AES_SBOX[s1 & 0xff]) ^ rk[rOff + 2];
  const o3 = ((AES_SBOX[s3 >>> 24] << 24) | (AES_SBOX[(s0 >>> 16) & 0xff] << 16) | (AES_SBOX[(s1 >>> 8) & 0xff] << 8) | AES_SBOX[s2 & 0xff]) ^ rk[rOff + 3];
  out[0] = (o0 >>> 24) & 0xff; out[1] = (o0 >>> 16) & 0xff; out[2] = (o0 >>> 8) & 0xff; out[3] = o0 & 0xff;
  out[4] = (o1 >>> 24) & 0xff; out[5] = (o1 >>> 16) & 0xff; out[6] = (o1 >>> 8) & 0xff; out[7] = o1 & 0xff;
  out[8] = (o2 >>> 24) & 0xff; out[9] = (o2 >>> 16) & 0xff; out[10] = (o2 >>> 8) & 0xff; out[11] = o2 & 0xff;
  out[12] = (o3 >>> 24) & 0xff; out[13] = (o3 >>> 16) & 0xff; out[14] = (o3 >>> 8) & 0xff; out[15] = o3 & 0xff;
}

function aesBuildInvKeyAndTables() {
  // Lazy inverse S-box for AES-CBC block decryption if needed
  const invSbox = new Uint8Array(256);
  for (let i = 0; i < 256; i++) invSbox[AES_SBOX[i]] = i;
  return invSbox;
}
let aesInvSbox: Uint8Array | null = null;

function aesInvSubMixBlock(rk: Uint32Array, block: Uint8Array, out: Uint8Array): void {
  if (!aesInvSbox) aesInvSbox = aesBuildInvKeyAndTables();
  const invS = aesInvSbox;
  const nr = (rk.length >>> 2) - 1;
  const state = new Uint8Array(16);
  const tmp = new Uint8Array(16);
  // AddRoundKey(nr)
  let rOff = nr << 2;
  for (let c = 0; c < 4; c++) {
    const w = rk[rOff + c];
    state[c * 4] = block[c * 4] ^ ((w >>> 24) & 0xff);
    state[c * 4 + 1] = block[c * 4 + 1] ^ ((w >>> 16) & 0xff);
    state[c * 4 + 2] = block[c * 4 + 2] ^ ((w >>> 8) & 0xff);
    state[c * 4 + 3] = block[c * 4 + 3] ^ (w & 0xff);
  }
  const mul = (a: number, b: number): number => {
    let p = 0, x = a & 0xff, y = b & 0xff;
    for (let i = 0; i < 8; i++) {
      if (y & 1) p ^= x;
      const hi = x & 0x80;
      x = (x << 1) & 0xff;
      if (hi) x ^= 0x1b;
      y >>>= 1;
    }
    return p;
  };
  for (let round = nr - 1; round >= 0; round--) {
    // InvShiftRows + InvSubBytes
    tmp[0] = invS[state[0]]; tmp[4] = invS[state[4]]; tmp[8] = invS[state[8]]; tmp[12] = invS[state[12]];
    tmp[1] = invS[state[13]]; tmp[5] = invS[state[1]]; tmp[9] = invS[state[5]]; tmp[13] = invS[state[9]];
    tmp[2] = invS[state[10]]; tmp[6] = invS[state[14]]; tmp[10] = invS[state[2]]; tmp[14] = invS[state[6]];
    tmp[3] = invS[state[7]]; tmp[7] = invS[state[11]]; tmp[11] = invS[state[15]]; tmp[15] = invS[state[3]];
    // AddRoundKey(round)
    rOff = round << 2;
    for (let c = 0; c < 4; c++) {
      const w = rk[rOff + c];
      tmp[c * 4] ^= (w >>> 24) & 0xff;
      tmp[c * 4 + 1] ^= (w >>> 16) & 0xff;
      tmp[c * 4 + 2] ^= (w >>> 8) & 0xff;
      tmp[c * 4 + 3] ^= w & 0xff;
    }
    if (round > 0) {
      // InvMixColumns
      for (let c = 0; c < 4; c++) {
        const i = c * 4;
        const a0 = tmp[i], a1 = tmp[i + 1], a2 = tmp[i + 2], a3 = tmp[i + 3];
        state[i] = mul(a0, 0x0e) ^ mul(a1, 0x0b) ^ mul(a2, 0x0d) ^ mul(a3, 0x09);
        state[i + 1] = mul(a0, 0x09) ^ mul(a1, 0x0e) ^ mul(a2, 0x0b) ^ mul(a3, 0x0d);
        state[i + 2] = mul(a0, 0x0d) ^ mul(a1, 0x09) ^ mul(a2, 0x0e) ^ mul(a3, 0x0b);
        state[i + 3] = mul(a0, 0x0b) ^ mul(a1, 0x0d) ^ mul(a2, 0x09) ^ mul(a3, 0x0e);
      }
    } else {
      out.set(tmp);
    }
  }
}

function ghashMul(x: Uint8Array, h: Uint8Array): void {
  const z = new Uint8Array(16);
  const v = new Uint8Array(h);
  for (let i = 0; i < 16; i++) {
    const xi = x[i];
    for (let bit = 7; bit >= 0; bit--) {
      if ((xi >>> bit) & 1) {
        for (let k = 0; k < 16; k++) z[k] ^= v[k];
      }
      const lsb = v[15] & 1;
      for (let k = 15; k > 0; k--) v[k] = (v[k] >>> 1) | ((v[k - 1] & 1) << 7);
      v[0] >>>= 1;
      if (lsb) v[0] ^= 0xe1;
    }
  }
  x.set(z);
}

/** GHASH over data, the last block filled up with zeros */
function ghashUpdate(x: Uint8Array, h: Uint8Array, data: Uint8Array): void {
  const native = data.length >= 16 ? nativeCrypto() : null;
  if (native && native.ghash(x, h, data)) return;
  for (let off = 0; off < data.length; off += 16) {
    const end = Math.min(16, data.length - off);
    for (let k = 0; k < end; k++) x[k] ^= data[off + k];
    ghashMul(x, h);
  }
}

function ghashDeriveJ0(h: Uint8Array, iv: Uint8Array): Uint8Array {
  const j0 = new Uint8Array(16);
  if (iv.length === 12) {
    j0.set(iv, 0);
    j0[15] = 1;
    return j0;
  }
  ghashUpdate(j0, h, iv);
  const bitLenHi = Math.floor((iv.length * 8) / 0x100000000) >>> 0;
  const bitLenLo = (iv.length * 8) >>> 0;
  const lenBlk = new Uint8Array(16);
  const dv = new DataView(lenBlk.buffer);
  dv.setUint32(8, bitLenHi, false);
  dv.setUint32(12, bitLenLo, false);
  for (let k = 0; k < 16; k++) j0[k] ^= lenBlk[k];
  ghashMul(j0, h);
  return j0;
}

export function createAesCtrStream(algorithm: string, keyRaw: any, ivRaw: any, isDecrypt = true) {
  const alg = String(algorithm || '').toLowerCase();
  const isCtr = /^aes-(?:128|192|256)-ctr$/.test(alg);
  const isGcm = /^aes-(?:128|192|256)-gcm$/.test(alg);
  const isCbc = /^aes-(?:128|192|256)-cbc$/.test(alg);
  if (!isCtr && !isGcm && !isCbc) {
    throw new Error(`Unsupported cipher algorithm: ${algorithm}`);
  }
  const keyBytes = toBytes(keyRaw, 'utf8');
  const ivBytes = toBytes(ivRaw, 'utf8');
  const rk = aesExpandEncKey(keyBytes);

  // AES-CBC mode (used by some custom MV/MZ decrypter plugins)
  if (isCbc) {
    if (ivBytes.length !== 16) throw new Error(`Invalid AES-CBC IV length: ${ivBytes.length}`);
    let autoPad = true;
    const chunks: Uint8Array[] = [];
    return {
      setAutoPadding(pad = true) { autoPad = Boolean(pad); return this; },
      setAuthTag() { return this; },
      setAAD() { return this; },
      getAuthTag() { return new MiniBuffer(16); },
      update(input: any, inputEncoding?: string, outputEncoding?: string): any {
        chunks.push(typeof input === 'string' ? toBytes(input, inputEncoding || 'utf8') : toBytes(input));
        const empty = new MiniBuffer(0);
        return outputEncoding ? empty.toString(outputEncoding) : empty;
      },
      final(outputEncoding?: string): any {
        const all = chunks.length === 1 ? chunks[0] : MiniBuffer.concat(chunks);
        const prev = new Uint8Array(ivBytes);
        if (isDecrypt) {
          if (all.length % 16 !== 0) throw new Error('Invalid AES-CBC ciphertext length');
          const out = new MiniBuffer(all.length);
          const dec = new Uint8Array(16);
          const native = nativeCrypto();
          const done = native && native.aesBlocks(2, rk, prev, all, 0, out, 0, all.length >>> 4) ? all.length : 0;
          for (let off = done; off < all.length; off += 16) {
            const blk = all.subarray(off, off + 16);
            aesInvSubMixBlock(rk, blk, dec);
            for (let k = 0; k < 16; k++) out[off + k] = dec[k] ^ prev[k];
            prev.set(blk);
          }
          let res: MiniBuffer = out;
          if (autoPad && out.length >= 16) {
            const pad = out[out.length - 1];
            if (pad >= 1 && pad <= 16) {
              let ok = true;
              for (let k = 1; k <= pad; k++) if (out[out.length - k] !== pad) { ok = false; break; }
              if (ok) res = out.subarray(0, out.length - pad);
            }
          }
          return outputEncoding ? res.toString(outputEncoding) : res;
        }
        const padLen = autoPad ? 16 - (all.length % 16) : 0;
        const out = new MiniBuffer(all.length + padLen);
        out.set(all, 0);
        if (autoPad) out.fill(padLen, all.length);
        const blk = new Uint8Array(16);
        const native = out.length % 16 === 0 ? nativeCrypto() : null;
        const done = native && native.aesBlocks(3, rk, prev, out, 0, out, 0, out.length >>> 4) ? out.length : 0;
        for (let off = done; off < out.length; off += 16) {
          for (let k = 0; k < 16; k++) blk[k] = out[off + k] ^ prev[k];
          aesEncryptBlock(rk, blk, prev);
          out.set(prev, off);
        }
        return outputEncoding ? out.toString(outputEncoding) : out;
      },
    };
  }

  // AES-CTR & AES-GCM modes (OMORI uses AES-256-CTR; KageDesu PKD Protector 2 & RmmzEncripterTool use AES-256-GCM)
  if (isCtr && ivBytes.length !== 16) {
    throw new Error(`Invalid AES-CTR IV length: ${ivBytes.length}`);
  }
  const nr = (rk.length >>> 2) - 1;
  let gcmH: Uint8Array | null = null;
  let gcmJ0: Uint8Array | null = null;
  let gcmAad: Uint8Array = new Uint8Array(0);
  let gcmAuthTag: Uint8Array | null = null;
  const gcmCipherChunks: Uint8Array[] = [];

  let ctrInit: Uint8Array;
  if (isGcm) {
    gcmH = new Uint8Array(16);
    aesEncryptBlock(rk, new Uint8Array(16), gcmH);
    gcmJ0 = ghashDeriveJ0(gcmH, ivBytes);
    ctrInit = new Uint8Array(gcmJ0);
    // GCM encryption/decryption starts at inc_32(J0)
    const j3 = (((ctrInit[12] << 24) | (ctrInit[13] << 16) | (ctrInit[14] << 8) | ctrInit[15]) + 1) >>> 0;
    ctrInit[12] = (j3 >>> 24) & 0xff;
    ctrInit[13] = (j3 >>> 16) & 0xff;
    ctrInit[14] = (j3 >>> 8) & 0xff;
    ctrInit[15] = j3 & 0xff;
  } else {
    ctrInit = ivBytes;
  }

  let c0 = ((ctrInit[0] << 24) | (ctrInit[1] << 16) | (ctrInit[2] << 8) | ctrInit[3]) >>> 0;
  let c1 = ((ctrInit[4] << 24) | (ctrInit[5] << 16) | (ctrInit[6] << 8) | ctrInit[7]) >>> 0;
  let c2 = ((ctrInit[8] << 24) | (ctrInit[9] << 16) | (ctrInit[10] << 8) | ctrInit[11]) >>> 0;
  let c3 = ((ctrInit[12] << 24) | (ctrInit[13] << 16) | (ctrInit[14] << 8) | ctrInit[15]) >>> 0;
  const keystream = new Uint8Array(16);
  let ksPos = 16;

  const computeGcmTag = (cipherBytes: Uint8Array): MiniBuffer => {
    const s = new Uint8Array(16);
    ghashUpdate(s, gcmH!, gcmAad);
    ghashUpdate(s, gcmH!, cipherBytes);
    const lenBlk = new Uint8Array(16);
    const dv = new DataView(lenBlk.buffer);
    dv.setUint32(0, Math.floor((gcmAad.length * 8) / 0x100000000) >>> 0, false);
    dv.setUint32(4, (gcmAad.length * 8) >>> 0, false);
    dv.setUint32(8, Math.floor((cipherBytes.length * 8) / 0x100000000) >>> 0, false);
    dv.setUint32(12, (cipherBytes.length * 8) >>> 0, false);
    for (let k = 0; k < 16; k++) s[k] ^= lenBlk[k];
    ghashMul(s, gcmH!);
    const eJ0 = new Uint8Array(16);
    aesEncryptBlock(rk, gcmJ0!, eJ0);
    const tag = new MiniBuffer(16);
    for (let k = 0; k < 16; k++) tag[k] = s[k] ^ eJ0[k];
    return tag;
  };

  return {
    setAutoPadding() { return this; },
    setAuthTag(tag: any) { gcmAuthTag = toBytes(tag); return this; },
    setAAD(aad: any) { gcmAad = toBytes(aad); return this; },
    getAuthTag(): MiniBuffer {
      if (!isGcm) return new MiniBuffer(0);
      const allC = gcmCipherChunks.length === 1 ? gcmCipherChunks[0] : MiniBuffer.concat(gcmCipherChunks);
      return computeGcmTag(allC);
    },
    update(input: any, inputEncoding?: string, outputEncoding?: string): any {
      const src = typeof input === 'string' ? toBytes(input, inputEncoding || 'utf8') : toBytes(input);
      const len = src.length;
      const out = new MiniBuffer(len);
      let i = 0;

      // Drain any leftover partial keystream bytes from a previous unaligned chunk
      while (ksPos < 16 && i < len) {
        out[i] = src[i] ^ keystream[ksPos++];
        i++;
      }

      // Hot 16-byte aligned block loop (zero intermediate array writes/reads)
      const rk0 = rk[0], rk1 = rk[1], rk2 = rk[2], rk3 = rk[3];
      const lastOff = nr << 2;
      const blocks = (len - i) >>> 4;
      const native = blocks >= 4 ? nativeCrypto() : null;
      if (native) {
        const chain = new Uint8Array(16);
        const dv = new DataView(chain.buffer);
        dv.setUint32(0, c0);
        dv.setUint32(4, c1);
        dv.setUint32(8, c2);
        dv.setUint32(12, c3);
        if (native.aesBlocks(isGcm ? 1 : 0, rk, chain, src, i, out, i, blocks)) {
          c0 = dv.getUint32(0);
          c1 = dv.getUint32(4);
          c2 = dv.getUint32(8);
          c3 = dv.getUint32(12);
          i += blocks * 16;
        }
      }
      while (i + 16 <= len) {
        let s0 = (c0 ^ rk0) >>> 0;
        let s1 = (c1 ^ rk1) >>> 0;
        let s2 = (c2 ^ rk2) >>> 0;
        let s3 = (c3 ^ rk3) >>> 0;
        c3 = (c3 + 1) >>> 0;
        if (c3 === 0 && !isGcm) {
          c2 = (c2 + 1) >>> 0;
          if (c2 === 0) {
            c1 = (c1 + 1) >>> 0;
            if (c1 === 0) c0 = (c0 + 1) >>> 0;
          }
        }
        for (let rOff = 4; rOff < lastOff; rOff += 4) {
          const t0 = (AES_TE0[s0 >>> 24] ^ AES_TE1[(s1 >>> 16) & 0xff] ^ AES_TE2[(s2 >>> 8) & 0xff] ^ AES_TE3[s3 & 0xff] ^ rk[rOff]) >>> 0;
          const t1 = (AES_TE0[s1 >>> 24] ^ AES_TE1[(s2 >>> 16) & 0xff] ^ AES_TE2[(s3 >>> 8) & 0xff] ^ AES_TE3[s0 & 0xff] ^ rk[rOff + 1]) >>> 0;
          const t2 = (AES_TE0[s2 >>> 24] ^ AES_TE1[(s3 >>> 16) & 0xff] ^ AES_TE2[(s0 >>> 8) & 0xff] ^ AES_TE3[s1 & 0xff] ^ rk[rOff + 2]) >>> 0;
          const t3 = (AES_TE0[s3 >>> 24] ^ AES_TE1[(s0 >>> 16) & 0xff] ^ AES_TE2[(s1 >>> 8) & 0xff] ^ AES_TE3[s2 & 0xff] ^ rk[rOff + 3]) >>> 0;
          s0 = t0; s1 = t1; s2 = t2; s3 = t3;
        }
        const o0 = ((AES_SBOX[s0 >>> 24] << 24) | (AES_SBOX[(s1 >>> 16) & 0xff] << 16) | (AES_SBOX[(s2 >>> 8) & 0xff] << 8) | AES_SBOX[s3 & 0xff]) ^ rk[lastOff];
        const o1 = ((AES_SBOX[s1 >>> 24] << 24) | (AES_SBOX[(s2 >>> 16) & 0xff] << 16) | (AES_SBOX[(s3 >>> 8) & 0xff] << 8) | AES_SBOX[s0 & 0xff]) ^ rk[lastOff + 1];
        const o2 = ((AES_SBOX[s2 >>> 24] << 24) | (AES_SBOX[(s3 >>> 16) & 0xff] << 16) | (AES_SBOX[(s0 >>> 8) & 0xff] << 8) | AES_SBOX[s1 & 0xff]) ^ rk[lastOff + 2];
        const o3 = ((AES_SBOX[s3 >>> 24] << 24) | (AES_SBOX[(s0 >>> 16) & 0xff] << 16) | (AES_SBOX[(s1 >>> 8) & 0xff] << 8) | AES_SBOX[s2 & 0xff]) ^ rk[lastOff + 3];
        out[i]      = src[i]      ^ (o0 >>> 24);
        out[i + 1]  = src[i + 1]  ^ ((o0 >>> 16) & 0xff);
        out[i + 2]  = src[i + 2]  ^ ((o0 >>> 8) & 0xff);
        out[i + 3]  = src[i + 3]  ^ (o0 & 0xff);
        out[i + 4]  = src[i + 4]  ^ (o1 >>> 24);
        out[i + 5]  = src[i + 5]  ^ ((o1 >>> 16) & 0xff);
        out[i + 6]  = src[i + 6]  ^ ((o1 >>> 8) & 0xff);
        out[i + 7]  = src[i + 7]  ^ (o1 & 0xff);
        out[i + 8]  = src[i + 8]  ^ (o2 >>> 24);
        out[i + 9]  = src[i + 9]  ^ ((o2 >>> 16) & 0xff);
        out[i + 10] = src[i + 10] ^ ((o2 >>> 8) & 0xff);
        out[i + 11] = src[i + 11] ^ (o2 & 0xff);
        out[i + 12] = src[i + 12] ^ (o3 >>> 24);
        out[i + 13] = src[i + 13] ^ ((o3 >>> 16) & 0xff);
        out[i + 14] = src[i + 14] ^ ((o3 >>> 8) & 0xff);
        out[i + 15] = src[i + 15] ^ (o3 & 0xff);
        i += 16;
      }

      // Tail <16 bytes
      if (i < len) {
        const block = new Uint8Array([
          (c0 >>> 24) & 0xff, (c0 >>> 16) & 0xff, (c0 >>> 8) & 0xff, c0 & 0xff,
          (c1 >>> 24) & 0xff, (c1 >>> 16) & 0xff, (c1 >>> 8) & 0xff, c1 & 0xff,
          (c2 >>> 24) & 0xff, (c2 >>> 16) & 0xff, (c2 >>> 8) & 0xff, c2 & 0xff,
          (c3 >>> 24) & 0xff, (c3 >>> 16) & 0xff, (c3 >>> 8) & 0xff, c3 & 0xff,
        ]);
        aesEncryptBlock(rk, block, keystream);
        c3 = (c3 + 1) >>> 0;
        if (c3 === 0 && !isGcm) {
          c2 = (c2 + 1) >>> 0;
          if (c2 === 0) {
            c1 = (c1 + 1) >>> 0;
            if (c1 === 0) c0 = (c0 + 1) >>> 0;
          }
        }
        ksPos = 0;
        while (i < len) {
          out[i] = src[i] ^ keystream[ksPos++];
          i++;
        }
      }
      if (isGcm) {
        gcmCipherChunks.push(isDecrypt ? src : out);
      }
      return outputEncoding ? out.toString(outputEncoding) : out;
    },
    final(outputEncoding?: string): any {
      if (isGcm && isDecrypt && gcmAuthTag) {
        const allC = gcmCipherChunks.length === 1 ? gcmCipherChunks[0] : MiniBuffer.concat(gcmCipherChunks);
        const expected = computeGcmTag(allC);
        let diff = expected.length >= gcmAuthTag.length && gcmAuthTag.length >= 12 ? 0 : 1;
        for (let k = 0; k < gcmAuthTag.length && k < expected.length; k++) {
          diff |= expected[k] ^ gcmAuthTag[k];
        }
        if (diff !== 0) {
          throw new Error('Unsupported state or unable to authenticate data');
        }
      }
      const empty = new MiniBuffer(0);
      return outputEncoding ? empty.toString(outputEncoding) : empty;
    },
  };
}

// ============================================================================
// Pure-TS RFC 1951 DEFLATE / RFC 1950 ZLIB / RFC 1952 GZIP (for Coffin's zlib.inflateSync)
// ============================================================================
const DEFLATE_LEN_BASE = new Uint16Array([
  3, 4, 5, 6, 7, 8, 9, 10, 11, 13, 15, 17, 19, 23, 27, 31,
  35, 43, 51, 59, 67, 83, 99, 115, 131, 163, 195, 227, 258,
]);
const DEFLATE_LEN_EXTRA = new Uint8Array([
  0, 0, 0, 0, 0, 0, 0, 0, 1, 1, 1, 1, 2, 2, 2, 2,
  3, 3, 3, 3, 4, 4, 4, 4, 5, 5, 5, 5, 0,
]);
const DEFLATE_DIST_BASE = new Uint16Array([
  1, 2, 3, 4, 5, 7, 9, 13, 17, 25, 33, 49, 65, 97, 129, 193,
  257, 385, 513, 769, 1025, 1537, 2049, 3073, 4097, 6145, 8193, 12289, 16385, 24577,
]);
const DEFLATE_DIST_EXTRA = new Uint8Array([
  0, 0, 0, 0, 1, 1, 2, 2, 3, 3, 4, 4, 5, 5, 6, 6,
  7, 7, 8, 8, 9, 9, 10, 10, 11, 11, 12, 12, 13, 13,
]);
const DEFLATE_CL_ORDER = new Uint8Array([
  16, 17, 18, 0, 8, 7, 9, 6, 10, 5, 11, 4, 12, 3, 13, 2, 14, 1, 15,
]);

function buildHuffmanTable(lengths: Uint8Array, numSyms: number): { table: Int32Array; maxBits: number } {
  let maxBits = 1;
  for (let i = 0; i < numSyms; i++) {
    if (lengths[i] > maxBits) maxBits = lengths[i];
  }
  if (maxBits > 15) maxBits = 15;
  const blCount = new Uint16Array(maxBits + 1);
  for (let i = 0; i < numSyms; i++) {
    const l = lengths[i];
    if (l > 0) blCount[l]++;
  }
  const nextCode = new Uint16Array(maxBits + 1);
  let code = 0;
  for (let bits = 1; bits <= maxBits; bits++) {
    code = (code + blCount[bits - 1]) << 1;
    nextCode[bits] = code;
  }
  const size = 1 << maxBits;
  const table = new Int32Array(size).fill(-1);
  for (let sym = 0; sym < numSyms; sym++) {
    const len = lengths[sym];
    if (len === 0) continue;
    const c = nextCode[len]++;
    // Reverse `len` bits for LSB-first DEFLATE bitstreams
    let rev = 0;
    for (let b = 0; b < len; b++) rev = (rev << 1) | ((c >>> b) & 1);
    const entry = (len << 16) | sym;
    const step = 1 << len;
    for (let idx = rev; idx < size; idx += step) {
      table[idx] = entry;
    }
  }
  return { table, maxBits };
}

let fixedLitTable: { table: Int32Array; maxBits: number } | null = null;
let fixedDistTable: { table: Int32Array; maxBits: number } | null = null;

export function inflateRawBytes(src: Uint8Array, startOffset = 0): MiniBuffer {
  let bytePos = startOffset;
  let bitBuf = 0;
  let bitCnt = 0;
  const srcLen = src.length;

  const ensureBits = (n: number) => {
    while (bitCnt < n) {
      bitBuf |= (bytePos < srcLen ? src[bytePos++] : 0) << bitCnt;
      bitCnt += 8;
    }
  };
  const readBits = (n: number): number => {
    if (n === 0) return 0;
    ensureBits(n);
    const val = bitBuf & ((1 << n) - 1);
    bitBuf >>>= n;
    bitCnt -= n;
    return val;
  };
  const decodeSym = (huff: { table: Int32Array; maxBits: number }): number => {
    ensureBits(huff.maxBits);
    const entry = huff.table[bitBuf & ((1 << huff.maxBits) - 1)];
    if (entry < 0) throw new Error('Invalid DEFLATE Huffman code');
    const len = entry >>> 16;
    bitBuf >>>= len;
    bitCnt -= len;
    return entry & 0xffff;
  };

  let out = new Uint8Array(Math.max(256, (srcLen - startOffset) * 3));
  let outPos = 0;
  const grow = (need: number) => {
    if (outPos + need <= out.length) return;
    let nextLen = out.length * 2;
    while (nextLen < outPos + need) nextLen *= 2;
    const next = new Uint8Array(nextLen);
    next.set(out.subarray(0, outPos));
    out = next;
  };

  let isFinal = 0;
  while (!isFinal) {
    isFinal = readBits(1);
    const btype = readBits(2);
    if (btype === 0) {
      // Uncompressed block
      bitBuf = 0;
      bitCnt = 0;
      if (bytePos + 4 > srcLen) throw new Error('Truncated uncompressed DEFLATE block');
      const len = src[bytePos] | (src[bytePos + 1] << 8);
      const nlen = src[bytePos + 2] | (src[bytePos + 3] << 8);
      bytePos += 4;
      if ((len ^ 0xffff) !== nlen) throw new Error('Corrupt uncompressed DEFLATE block length');
      if (bytePos + len > srcLen) throw new Error('Truncated uncompressed DEFLATE data');
      grow(len);
      out.set(src.subarray(bytePos, bytePos + len), outPos);
      outPos += len;
      bytePos += len;
    } else if (btype === 1 || btype === 2) {
      let litHuff: { table: Int32Array; maxBits: number };
      let distHuff: { table: Int32Array; maxBits: number };
      if (btype === 1) {
        if (!fixedLitTable || !fixedDistTable) {
          const ll = new Uint8Array(288);
          for (let i = 0; i <= 143; i++) ll[i] = 8;
          for (let i = 144; i <= 255; i++) ll[i] = 9;
          for (let i = 256; i <= 279; i++) ll[i] = 7;
          for (let i = 280; i <= 287; i++) ll[i] = 8;
          const dl = new Uint8Array(32).fill(5);
          fixedLitTable = buildHuffmanTable(ll, 288);
          fixedDistTable = buildHuffmanTable(dl, 32);
        }
        litHuff = fixedLitTable;
        distHuff = fixedDistTable;
      } else {
        const hlit = readBits(5) + 257;
        const hdist = readBits(5) + 1;
        const hclen = readBits(4) + 4;
        const clLens = new Uint8Array(19);
        for (let i = 0; i < hclen; i++) clLens[DEFLATE_CL_ORDER[i]] = readBits(3);
        const clHuff = buildHuffmanTable(clLens, 19);
        const totalCodes = hlit + hdist;
        const codeLens = new Uint8Array(totalCodes);
        let idx = 0;
        while (idx < totalCodes) {
          const sym = decodeSym(clHuff);
          if (sym < 16) {
            codeLens[idx++] = sym;
          } else if (sym === 16) {
            const rep = readBits(2) + 3;
            const prev = idx > 0 ? codeLens[idx - 1] : 0;
            for (let r = 0; r < rep && idx < totalCodes; r++) codeLens[idx++] = prev;
          } else if (sym === 17) {
            const rep = readBits(3) + 3;
            idx += rep;
          } else {
            const rep = readBits(7) + 11;
            idx += rep;
          }
        }
        litHuff = buildHuffmanTable(codeLens.subarray(0, hlit), hlit);
        distHuff = buildHuffmanTable(codeLens.subarray(hlit, totalCodes), hdist);
      }

      for (;;) {
        const sym = decodeSym(litHuff);
        if (sym < 256) {
          if (outPos >= out.length) grow(1);
          out[outPos++] = sym;
        } else if (sym === 256) {
          break;
        } else {
          const lenIdx = sym - 257;
          const length = DEFLATE_LEN_BASE[lenIdx] + readBits(DEFLATE_LEN_EXTRA[lenIdx]);
          const distSym = decodeSym(distHuff);
          const dist = DEFLATE_DIST_BASE[distSym] + readBits(DEFLATE_DIST_EXTRA[distSym]);
          if (dist > outPos) throw new Error('Invalid DEFLATE back-reference distance');
          grow(length);
          let srcIdx = outPos - dist;
          for (let k = 0; k < length; k++) {
            out[outPos++] = out[srcIdx++];
          }
        }
      }
    } else {
      throw new Error(`Invalid DEFLATE block type: ${btype}`);
    }
  }
  return new MiniBuffer(out.subarray(0, outPos));
}

export function inflateZlibBytes(input: Uint8Array): MiniBuffer {
  if (input.length < 2) throw new Error('Truncated zlib stream');
  const cmf = input[0];
  const flg = input[1];
  if ((cmf & 0x0f) !== 8 || ((cmf << 8) + flg) % 31 !== 0) {
    throw new Error('Invalid zlib header');
  }
  const fdict = (flg & 0x20) ? 4 : 0;
  return inflateRawBytes(input, 2 + fdict);
}

export function gunzipBytes(input: Uint8Array): MiniBuffer {
  if (input.length < 10 || input[0] !== 0x1f || input[1] !== 0x8b) {
    throw new Error('Invalid gzip header');
  }
  const flg = input[3];
  let pos = 10;
  if (flg & 0x04) { const xlen = input[pos] | (input[pos + 1] << 8); pos += 2 + xlen; }
  if (flg & 0x08) { while (pos < input.length && input[pos++] !== 0) { /* fname */ } }
  if (flg & 0x10) { while (pos < input.length && input[pos++] !== 0) { /* fcomment */ } }
  if (flg & 0x02) pos += 2;
  return inflateRawBytes(input, pos);
}

export function resolveSafeSdPath(wwwRoot: string, raw: string): string | null {
  let p = String(raw ?? '').trim();
  if (!p) return null;
  p = p.replace(/\\/g, '/');
  if (p.startsWith('sdmc:/')) {
    const segs = p.slice(6).split('/').filter((s) => s && s !== '.');
    const resolved: string[] = [];
    for (const s of segs) {
      if (s === '..') {
        if (resolved.length === 0) return null;
        resolved.pop();
      } else {
        resolved.push(s);
      }
    }
    return `sdmc:/${resolved.join('/')}`;
  }
  const appRoot = wwwRoot.replace(/\/+$/, '').replace(/\/www$/i, '');
  const baseSegs = appRoot.replace(/^sdmc:\/+/i, '').split('/').filter(Boolean);
  const relSegs = p.replace(/^\/+/, '').split('/').filter((s) => s && s !== '.');
  const resolved = [...baseSegs];
  for (const s of relSegs) {
    if (s === '..') {
      if (resolved.length <= 1) return null;
      resolved.pop();
    } else {
      resolved.push(s);
    }
  }
  return `sdmc:/${resolved.join('/')}`;
}

export function installNodeCompat(
  target: Record<string, any>,
  sw: SwitchApi | null,
  wwwRoot: string,
  saveDir: string,
  logFn?: (s: string) => void,
  gameDir?: string,
  gameTitle = 'RPG Maker MV',
  exeName = 'Game.exe',
): void {
  const cleanWww = wwwRoot.replace(/\/+$/, '');
  const appRoot = (gameDir || cleanWww.replace(/\/www$/i, '')).replace(/\/+$/, '');
  const cleanSaveDir = saveDir.replace(/\/+$/, '');

  const dirCache = new Map<string, Map<string, string>>();
  // Optional _jp_map.txt support so Node `fs` plugins resolve FTP-safe ASCII-renamed Japanese files
  // just like AssetReader (`<original UTF-8 relPath>\t<ascii relPath>`).
  const jpToAsciiByFull = new Map<string, string>();
  const jpVirtualNamesByDir = new Map<string, Map<string, string>>(); // lowerDir -> Map<lowerAsciiBase, origName>

  function normRelForJp(s: string): string {
    return s.replace(/\\/g, '/').replace(/^(?:\.\/)+/, '').replace(/^\/+/, '').replace(/\/+$/, '');
  }

  function addJpPair(baseRoot: string, origRelRaw: string, asciiRelRaw: string): void {
    const origRel = normRelForJp(origRelRaw);
    const asciiRel = normRelForJp(asciiRelRaw);
    if (!origRel || !asciiRel) return;
    const fullOrigLow = `${baseRoot}/${origRel}`.toLowerCase();
    const fullAscii = `${baseRoot}/${asciiRel}`;
    jpToAsciiByFull.set(fullOrigLow, fullAscii);

    const origSlash = origRel.lastIndexOf('/');
    const asciiSlash = asciiRel.lastIndexOf('/');
    const origDir = origSlash >= 0 ? `${baseRoot}/${origRel.slice(0, origSlash)}` : baseRoot;
    const origBase = origSlash >= 0 ? origRel.slice(origSlash + 1) : origRel;
    const asciiBase = asciiSlash >= 0 ? asciiRel.slice(asciiSlash + 1) : asciiRel;
    // Listings go by the folder on the SD card; a renamed folder is found under its original name too
    const asciiDir = asciiSlash >= 0 ? `${baseRoot}/${asciiRel.slice(0, asciiSlash)}` : baseRoot;
    if (origDir.toLowerCase() !== asciiDir.toLowerCase()) jpToAsciiByFull.set(origDir.toLowerCase(), asciiDir);
    let dirMap = jpVirtualNamesByDir.get(asciiDir.toLowerCase());
    if (!dirMap) {
      dirMap = new Map<string, string>();
      jpVirtualNamesByDir.set(asciiDir.toLowerCase(), dirMap);
    }
    dirMap.set(asciiBase.toLowerCase(), origBase);
  }

  function loadNodeJpMap(mapPath: string): void {
    if (!sw) return;
    try {
      if (sw.statSync(mapPath) === null) return;
      const buf = sw.readFileSync(mapPath);
      if (!buf) return;
      const text = decodeUtf8Safe(buf instanceof Uint8Array ? buf : new Uint8Array(buf), true);
      for (const rawLine of text.split(/\r?\n/)) {
        const line = rawLine.trim();
        if (!line || line.startsWith('#')) continue;
        const tab = line.indexOf('\t');
        if (tab <= 0) continue;
        const orig = line.slice(0, tab).trim().replace(/\\/g, '/');
        const ascii = line.slice(tab + 1).trim().replace(/\\/g, '/');
        addJpPair(appRoot, orig, ascii);
        const strippedOrig = orig.replace(/^(?:[^/]+\/)*?www\/+/i, '');
        const strippedAscii = ascii.replace(/^(?:[^/]+\/)*?www\/+/i, '');
        addJpPair(cleanWww, strippedOrig, strippedAscii);
        if (cleanWww !== appRoot) {
          addJpPair(appRoot, strippedOrig, strippedAscii);
        }
      }
    } catch { /* ignore if absent */ }
  }

  loadNodeJpMap(`${cleanWww}/_jp_map.txt`);
  if (cleanWww !== appRoot) loadNodeJpMap(`${appRoot}/_jp_map.txt`);
  {
    const slash = appRoot.lastIndexOf('/');
    if (slash > 'sdmc:/'.length) loadNodeJpMap(`${appRoot.slice(0, slash)}/_jp_map.txt`);
  }

  function resolveExistingSdPath(candidate: string): string | null {
    const jpHit = jpToAsciiByFull.get(candidate.toLowerCase());
    if (jpHit && jpHit.toLowerCase() !== candidate.toLowerCase()) {
      const resolvedJp = resolveExistingSdPath(jpHit);
      if (resolvedJp) return resolvedJp;
    }
    try {
      if (sw && sw.statSync(candidate) !== null) return candidate;
    } catch { /* fall through */ }
    if (!sw || !candidate.startsWith('sdmc:/')) return null;
    const segs = candidate.slice(6).split('/').filter(Boolean);
    let current = 'sdmc:';
    for (const seg of segs) {
      const exact = `${current}/${seg}`;
      try {
        if (sw.statSync(exact) !== null) {
          current = exact;
          continue;
        }
      } catch { /* try case-insensitive dir scan */ }
      let entries = dirCache.get(current);
      if (!entries) {
        entries = new Map<string, string>();
        try {
          const list = sw.readDirSync(`${current}/`);
          if (list) {
            for (const name of list) entries.set(name.toLowerCase(), name);
          }
        } catch { /* ignore */ }
        dirCache.set(current, entries);
      }
      const matched = entries.get(seg.toLowerCase());
      if (!matched) return null;
      current = `${current}/${matched}`;
    }
    return current;
  }

  function tryResolveReadCandidate(rawInput: string): string | null {
    const safe = resolveSafeSdPath(cleanWww, rawInput);
    if (safe) {
      // Save paths always route to cleanSaveDir first
      if (/\/save(\/|$)/i.test(safe)) {
        const saveMapped = mapWritePath(rawInput);
        if (saveMapped) {
          const saveHit = resolveExistingSdPath(saveMapped);
          if (saveHit) return saveHit;
        }
      }
      const hit = resolveExistingSdPath(safe);
      if (hit) return hit;
      // MV `www/` relative-path fallback when a plugin calls `fs.readFileSync('img/...')` or `data/...`
      const appPrefix = `${appRoot.toLowerCase()}/`;
      if (cleanWww !== appRoot && safe.toLowerCase().startsWith(appPrefix)) {
        const rel = safe.slice(appRoot.length + 1);
        if (rel && !/^www(\/|$)/i.test(rel)) {
          const wwwHit = resolveExistingSdPath(`${cleanWww}/${rel}`);
          if (wwwHit) return wwwHit;
        }
      }
      // Flat web-export fallback when a game requests `www/foo` on a flat gameDir without `/www`
      if (cleanWww === appRoot && safe.toLowerCase().startsWith(`${appPrefix}www/`)) {
        const flatAlt = `${appRoot}/${safe.slice(appRoot.length + 5)}`;
        const flatHit = resolveExistingSdPath(flatAlt);
        if (flatHit) return flatHit;
      }
    }
    const mapped = mapWritePath(rawInput);
    if (mapped) {
      const hit = resolveExistingSdPath(mapped);
      if (hit) return hit;
    }
    return null;
  }

  function resolveReadPath(raw: string): string | null {
    const s = String(raw ?? '');
    const hit = tryResolveReadCandidate(s);
    if (hit) return hit;
    if (s.includes('%')) {
      try {
        const dec = decodeURIComponent(s);
        if (dec !== s) {
          const decHit = tryResolveReadCandidate(dec);
          if (decHit) return decHit;
        }
      } catch { /* malformed URI escape */ }
    }
    return resolveSafeSdPath(cleanWww, s) ?? mapWritePath(s);
  }

  // Redirect writes targeting `save/` or screenshots safely into the active game's folder.
  function mapWritePath(raw: string): string | null {
    const resolved = resolveSafeSdPath(cleanWww, raw);
    if (!resolved) return null;
    const low = resolved.toLowerCase();
    const lowSave = cleanSaveDir.toLowerCase();
    if (low === lowSave || low.startsWith(`${lowSave}/`)) {
      return resolved;
    }
    if (/\/save(\/|$)/i.test(resolved)) {
      const idx = low.lastIndexOf('/save');
      const tail = resolved.slice(idx + 5);
      return `${cleanSaveDir}${tail}`;
    }
    if (low.includes('game clear') || low.includes('screenshot')) {
      const base = resolved.split('/').pop() || 'capture.png';
      return `${appRoot}/screenshots/${base}`;
    }
    // Never allow arbitrary writes outside appRoot or cleanSaveDir
    const lowApp = appRoot.toLowerCase();
    if (low !== lowApp && !low.startsWith(`${lowApp}/`)) {
      return `${appRoot}/userdata/${resolved.split('/').pop() || 'file.dat'}`;
    }
    return resolved;
  }

  const pathMod: Record<string, any> = {
    sep: '/',
    delimiter: ':',
    normalize(p: string): string {
      const s = String(p ?? '');
      if (!s) return '.';
      return pathMod.join(s);
    },
    dirname(p: string): string {
      const n = String(p ?? '').replace(/\\/g, '/').replace(/\/+$/, '');
      const i = n.lastIndexOf('/');
      return i <= 0 ? (n.startsWith('sdmc:') ? 'sdmc:/' : n.startsWith('/') ? '/' : '.') : n.slice(0, i);
    },
    basename(p: string, ext?: string): string {
      const n = String(p ?? '').replace(/\\/g, '/').replace(/\/+$/, '');
      const i = n.lastIndexOf('/');
      let base = i >= 0 ? n.slice(i + 1) : n;
      if (ext && base.endsWith(ext)) base = base.slice(0, -ext.length);
      return base;
    },
    join(...parts: string[]): string {
      const nonEmpty = parts.map((p) => String(p ?? '')).filter((p) => p.length > 0);
      if (nonEmpty.length === 0) return '.';
      const lastPart = nonEmpty[nonEmpty.length - 1].replace(/\\/g, '/');
      const trailingSlash = lastPart.length > 1 && lastPart.endsWith('/');
      const raw = nonEmpty.join('/').replace(/\\/g, '/');
      const prefix = raw.startsWith('sdmc:/') ? 'sdmc:/' : raw.startsWith('/') ? '/' : '';
      const rest = prefix ? raw.slice(prefix.length) : raw;
      const out: string[] = [];
      for (const seg of rest.split('/')) {
        if (!seg || seg === '.') continue;
        if (seg === '..' && out.length > 0 && out[out.length - 1] !== '..') out.pop();
        else out.push(seg);
      }
      const joined = prefix + out.join('/');
      if (!joined) return prefix || '.';
      return trailingSlash && !joined.endsWith('/') ? `${joined}/` : joined;
    },
    // As in Node: the last full path wins, and a relative one starts at the current folder
    resolve(...parts: string[]): string {
      const list = parts.map((p) => String(p ?? '').replace(/\\/g, '/')).filter(Boolean);
      let from = 0;
      for (let i = 0; i < list.length; i++) if (/^(?:sdmc:|[a-zA-Z]:)\//i.test(list[i])) from = i;
      const used = list.slice(from);
      if (used.length === 0 || !pathMod.isAbsolute(used[0])) used.unshift(appRoot);
      return pathMod.join(...used).replace(/\/+$/, '') || '/';
    },
    relative(from: string, to: string): string {
      const f = pathMod.resolve(from).replace(/^sdmc:/i, '').split('/').filter(Boolean);
      const t = pathMod.resolve(to).replace(/^sdmc:/i, '').split('/').filter(Boolean);
      let common = 0;
      while (common < f.length && common < t.length && f[common].toLowerCase() === t[common].toLowerCase()) {
        common++;
      }
      const up: string[] = [];
      for (let i = common; i < f.length; i++) up.push('..');
      return [...up, ...t.slice(common)].join('/');
    },
    extname(p: string): string {
      const b = pathMod.basename(p);
      const i = b.lastIndexOf('.');
      return i > 0 ? b.slice(i) : '';
    },
    isAbsolute(p: string): boolean {
      const n = String(p ?? '').replace(/\\/g, '/');
      return n.startsWith('/') || n.startsWith('sdmc:/') || /^[a-zA-Z]:\//.test(n);
    },
    parse(p: string): { root: string; dir: string; base: string; ext: string; name: string } {
      const n = String(p ?? '').replace(/\\/g, '/');
      const root = n.startsWith('sdmc:/') ? 'sdmc:/' : n.startsWith('/') ? '/' : /^[a-zA-Z]:\//.test(n) ? n.slice(0, 3) : '';
      const trimmed = n.length > root.length ? n.replace(/\/+$/, '') : n;
      const slash = trimmed.lastIndexOf('/');
      const dir = slash < 0 ? '' : slash === 0 ? '/' : (root && slash < root.length ? root : trimmed.slice(0, slash));
      const base = trimmed === root ? '' : (slash >= 0 ? trimmed.slice(slash + 1) : trimmed);
      const dot = base.lastIndexOf('.');
      const ext = dot > 0 ? base.slice(dot) : '';
      const name = dot > 0 ? base.slice(0, dot) : base;
      return { root, dir, base, ext, name };
    },
    format(obj: { root?: string; dir?: string; base?: string; ext?: string; name?: string }): string {
      if (!obj) return '';
      const dir = obj.dir || obj.root || '';
      const base = obj.base || `${obj.name || ''}${obj.ext || ''}`;
      if (!dir) return base;
      return dir.endsWith('/') ? `${dir}${base}` : `${dir}/${base}`;
    },
  };
  pathMod.posix = pathMod;
  pathMod.win32 = pathMod;

  // Node's error for a missing file: plugins look at `code` to tell it from other errors
  function enoent(path: unknown): Error {
    return Object.assign(new Error(`ENOENT: ${path}`), { code: 'ENOENT', errno: -2, path: String(path) });
  }

  const existsCache = new Map<string, boolean>();
  const invalidateExistsCache = () => { if (existsCache.size > 0) existsCache.clear(); };

  const viaCallback = (work: () => void, cb?: (err: Error | null) => void): void => {
    let err: Error | null = null;
    try { work(); } catch (e) { err = e as Error; }
    if (typeof cb === 'function') setTimeout(() => cb(err), 0);
  };

  // sw.removeSync deletes a folder with everything in it: only inside the game's own folders, never those
  // folders themselves, and only with { recursive: true } when something is in it.
  function removeEntry(raw: string, recursive: boolean, force: boolean, folderOnly = false): void {
    if (!sw) return;
    const mapped = mapWritePath(raw);
    const p = mapped ? resolveExistingSdPath(mapped)?.replace(/\/+$/, '') : null;
    const st = p ? sw.statSync(p) : null;
    if (!p || !st) {
      if (force) return;
      throw enoent(raw);
    }
    const fail = (code: string): Error => Object.assign(new Error(`${code}: ${raw}`), { code, path: String(raw) });
    const low = p.toLowerCase();
    for (const keep of [appRoot, cleanWww, cleanSaveDir]) {
      const k = keep.toLowerCase();
      if (low === k || k.startsWith(`${low}/`)) throw fail('EPERM');
    }
    const isDir = ((st.mode ?? S_IFREG) & 0o170000) === S_IFDIR;
    if (folderOnly && !isDir) throw fail('ENOTDIR');
    if (isDir && !recursive) {
      if (!folderOnly) throw fail('ERR_FS_EISDIR');
      if ((sw.readDirSync(`${p}/`) ?? []).length > 0) throw fail('ENOTEMPTY');
    }
    sw.removeSync(p);
    dirCache.clear();
    invalidateExistsCache();
  }

  interface OpenFlags { read: boolean; write: boolean; append: boolean; create: boolean; truncate: boolean; exclusive: boolean }
  const openFiles = new Map<number, OpenFlags & { raw: string; pos: number }>();
  let nextFd = 3;
  const badFd = (): Error => Object.assign(new Error('EBADF: bad file descriptor'), { code: 'EBADF' });
  const openFile = (fd: number) => {
    const file = openFiles.get(fd);
    if (!file) throw badFd();
    return file;
  };
  /** 'r', 'r+', 'w', 'wx', 'w+', 'a' ... or the numbers Node uses for them on Linux */
  const openFlags = (flags: string | number): OpenFlags => {
    if (typeof flags === 'number') {
      const how = flags & 3;
      return {
        read: how !== 1, write: how !== 0, append: (flags & 0o2000) !== 0,
        create: (flags & 0o100) !== 0, truncate: (flags & 0o1000) !== 0, exclusive: (flags & 0o200) !== 0,
      };
    }
    const f = String(flags ?? 'r');
    const kind = f[0];
    const plus = f.includes('+');
    return {
      read: kind === 'r' || plus, write: kind !== 'r' || plus, append: kind === 'a',
      create: kind !== 'r', truncate: kind === 'w', exclusive: f.includes('x'),
    };
  };

  const fsMod: Record<string, any> = {
    constants: {
      F_OK: 0, R_OK: 4, W_OK: 2, X_OK: 1,
      O_RDONLY: 0, O_WRONLY: 1, O_RDWR: 2, O_CREAT: 0o100, O_EXCL: 0o200, O_TRUNC: 0o1000, O_APPEND: 0o2000,
    },
    existsSync(raw: string): boolean {
      if (!sw) return false;
      const key = String(raw ?? '');
      const cached = existsCache.get(key);
      if (cached !== undefined) return cached;
      const p = resolveReadPath(key);
      let ok = false;
      if (p) {
        try { ok = sw.statSync(p) !== null; } catch { ok = false; }
      }
      if (existsCache.size > 4096) existsCache.clear();
      existsCache.set(key, ok);
      return ok;
    },
    exists(raw: string, cb?: (ok: boolean) => void): void {
      const ok = fsMod.existsSync(raw);
      if (cb) setTimeout(() => cb(ok), 0);
    },
    accessSync(raw: string): void {
      if (!fsMod.existsSync(raw)) throw enoent(raw);
    },
    access(raw: string, modeOrCb?: any, maybeCb?: any): void {
      const cb = typeof modeOrCb === 'function' ? modeOrCb : maybeCb;
      const err = fsMod.existsSync(raw) ? null : enoent(raw);
      if (cb) setTimeout(() => cb(err), 0);
    },
    statSync(raw: string, options?: { throwIfNoEntry?: boolean }): any {
      const p = sw ? resolveReadPath(raw) : null;
      const st = p ? sw!.statSync(p) : null;
      if (!st) {
        if (options?.throwIfNoEntry === false) return undefined;
        throw enoent(raw);
      }
      const mode = st.mode ?? S_IFREG;
      const mtimeMs = (st.mtime ?? 0) * 1000;
      const atimeMs = (st.atime || st.mtime || 0) * 1000;
      const ctimeMs = (st.ctime || st.mtime || 0) * 1000;
      return {
        mode,
        size: st.size ?? 0,
        mtimeMs,
        atimeMs,
        ctimeMs,
        birthtimeMs: ctimeMs,
        mtime: new Date(mtimeMs),
        atime: new Date(atimeMs),
        ctime: new Date(ctimeMs),
        birthtime: new Date(ctimeMs),
        isDirectory: () => (mode & 0o170000) === S_IFDIR,
        isFile: () => (mode & 0o170000) === S_IFREG,
        isSymbolicLink: () => false,
      };
    },
    lstatSync(raw: string, options?: any) {
      return fsMod.statSync(raw, options);
    },
    realpathSync(raw: string): string {
      return resolveReadPath(raw) ?? String(raw);
    },
    stat(raw: string, optsOrCb?: any, maybeCb?: (err: Error | null, st?: any) => void): void {
      const cb = typeof optsOrCb === 'function' ? optsOrCb : maybeCb;
      try {
        const st = fsMod.statSync(raw);
        if (cb) setTimeout(() => cb(null, st), 0);
      } catch (e) {
        if (cb) setTimeout(() => cb(e as Error), 0);
      }
    },
    lstat(raw: string, optsOrCb?: any, maybeCb?: (err: Error | null, st?: any) => void): void {
      fsMod.stat(raw, optsOrCb, maybeCb);
    },
    readFileSync(raw: string, options?: string | { encoding?: string } | null): string | MiniBuffer {
      if (!sw) throw enoent(raw);
      const p = resolveReadPath(raw);
      const bytes = p ? sw.readFileSync(p) : null;
      if (bytes === null) throw enoent(raw);
      const enc = typeof options === 'string' ? options : options?.encoding;
      if (enc) return new MiniBuffer(bytes).toString(enc);
      return new MiniBuffer(bytes);
    },
    readFile(
      raw: string,
      optionsOrCb?: string | { encoding?: string } | null | ((err: Error | null, data?: any) => void),
      maybeCb?: (err: Error | null, data?: any) => void,
    ): void {
      const cb = typeof optionsOrCb === 'function' ? optionsOrCb : maybeCb;
      const opts = typeof optionsOrCb === 'function' ? undefined : optionsOrCb;
      if (!cb) return;
      if (!sw) {
        setTimeout(() => cb(enoent(raw)), 0);
        return;
      }
      const p = resolveReadPath(raw);
      if (!p) {
        setTimeout(() => cb(enoent(raw)), 0);
        return;
      }
      const enc = typeof opts === 'string' ? opts : opts?.encoding;
      void (async () => {
        const isAsyncRead = typeof sw.readFile === 'function';
        let out: any;
        try {
          const bytes = isAsyncRead ? await sw.readFile(p) : sw.readFileSync(p);
          if (bytes === null) {
            if (isAsyncRead) cb(enoent(raw));
            else setTimeout(() => cb(enoent(raw)), 0);
            return;
          }
          const buf = new MiniBuffer(bytes);
          out = enc ? buf.toString(enc) : buf;
        } catch (err) {
          const e = err instanceof Error ? err : new Error(String(err));
          if (isAsyncRead) cb(e);
          else setTimeout(() => cb(e), 0);
          return;
        }
        if (isAsyncRead) {
          cb(null, out);
        } else {
          setTimeout(() => cb(null, out), 0);
        }
      })();
    },
    writeFileSync(
      raw: string,
      data: string | Uint8Array | ArrayBuffer,
      options?: string | { encoding?: string | null } | null,
    ): void {
      if (!sw) return;
      const p = mapWritePath(raw);
      if (!p) return;
      const parent = pathMod.dirname(p);
      ensureDir(sw, parent);
      dirCache.delete(parent);
      invalidateExistsCache();
      if (typeof data === 'string') {
        const enc = (typeof options === 'string' ? options : options?.encoding || 'utf8').toLowerCase();
        let encoded: Uint8Array;
        if (enc === 'base64') encoded = decodeBase64(data);
        else if (enc === 'hex') encoded = decodeHex(data);
        else if (enc === 'latin1' || enc === 'binary' || enc === 'ascii') encoded = encodeLatin1(data);
        else encoded = encodeUtf8Safe(data);
        const copy = encoded.byteOffset === 0 && encoded.byteLength === encoded.buffer.byteLength
          ? (encoded.buffer as ArrayBuffer)
          : encoded.slice().buffer;
        sw.writeFileSync(p, copy);
      } else if (isRawArrayBuffer(data)) {
        sw.writeFileSync(p, data);
      } else {
        const copy = new Uint8Array(data.byteLength);
        copy.set(new Uint8Array(data.buffer, data.byteOffset, data.byteLength));
        sw.writeFileSync(p, copy.buffer);
      }
    },
    writeFile(
      raw: string,
      data: string | Uint8Array | ArrayBuffer,
      optionsOrCb?: any,
      maybeCb?: (err: Error | null) => void,
    ): void {
      const cb = typeof optionsOrCb === 'function' ? optionsOrCb : maybeCb;
      const opts = typeof optionsOrCb === 'function' ? undefined : optionsOrCb;
      try {
        fsMod.writeFileSync(raw, data, opts);
        if (cb) setTimeout(() => cb(null), 0);
      } catch (e) {
        if (cb) setTimeout(() => cb(e as Error), 0);
      }
    },
    appendFileSync(
      raw: string,
      data: string | Uint8Array | ArrayBuffer,
      options?: string | { encoding?: string | null } | null,
    ): void {
      if (!sw) return;
      const p = mapWritePath(raw);
      if (!p) return;
      const enc = typeof options === 'string' ? options : options?.encoding;
      const addBytes = typeof data === 'string' && enc ? new MiniBuffer(data, enc) : toBytes(data);
      if (typeof sw.appendFileSync === 'function') {
        // without reading and writing the whole file again (a plugin's growing log)
        const parent = pathMod.dirname(p);
        ensureDir(sw, parent);
        sw.appendFileSync(p, new Uint8Array(addBytes).buffer);
        dirCache.delete(parent);
        invalidateExistsCache();
        return;
      }
      const prev = (() => {
        try { return sw.readFileSync(p); } catch { return null; }
      })();
      if (!prev) {
        fsMod.writeFileSync(raw, addBytes);
        return;
      }
      const prevBytes = new Uint8Array(prev);
      const combined = new Uint8Array(prevBytes.byteLength + addBytes.byteLength);
      combined.set(prevBytes, 0);
      combined.set(addBytes, prevBytes.byteLength);
      fsMod.writeFileSync(raw, combined);
    },
    // Files by number: opened, read and written in parts. Each write goes to the SD card at once.
    openSync(raw: string, flags: string | number = 'r'): number {
      const f = openFlags(flags);
      const there = fsMod.existsSync(raw);
      const failed = (code: string): Error => Object.assign(new Error(`${code}: ${raw}`), { code, path: String(raw) });
      if (there && f.exclusive) throw failed('EEXIST');
      if (!there && !f.create) throw enoent(raw);
      if (there && fsMod.statSync(raw).isDirectory()) throw failed('EISDIR');
      if (f.write && (!there || f.truncate)) fsMod.writeFileSync(raw, new Uint8Array(0));
      const fd = nextFd++;
      openFiles.set(fd, { raw, pos: 0, ...f });
      return fd;
    },
    closeSync(fd: number): void {
      openFile(fd);
      openFiles.delete(fd);
    },
    fstatSync(fd: number): any {
      return fsMod.statSync(openFile(fd).raw);
    },
    fsyncSync(fd: number): void { openFile(fd); },
    /** writeSync(fd, buffer[, offset[, length[, position]]]) or writeSync(fd, text[, position[, encoding]]) */
    writeSync(fd: number, data: any, a?: any, b?: any, c?: any): number {
      const file = openFile(fd);
      if (!file.write) throw badFd();
      const isText = typeof data === 'string';
      let bytes: Uint8Array = isText ? new MiniBuffer(data, typeof b === 'string' ? b : 'utf8') : toBytes(data);
      if (!isText) {
        const from = typeof a === 'number' ? a : 0;
        bytes = bytes.subarray(from, typeof b === 'number' ? from + b : undefined);
      }
      const position = isText ? a : c;
      if (file.append) {
        fsMod.appendFileSync(file.raw, bytes);
        return bytes.byteLength;
      }
      const at = typeof position === 'number' ? position : file.pos;
      const old = fsMod.readFileSync(file.raw) as Uint8Array;
      const out = new Uint8Array(Math.max(old.byteLength, at + bytes.byteLength));
      out.set(old);
      out.set(bytes, at);
      fsMod.writeFileSync(file.raw, out);
      if (typeof position !== 'number') file.pos = at + bytes.byteLength;
      return bytes.byteLength;
    },
    readSync(fd: number, target: any, offset = 0, length?: number, position?: number | null): number {
      const file = openFile(fd);
      if (!file.read) throw badFd();
      const all = fsMod.readFileSync(file.raw) as Uint8Array;
      const at = typeof position === 'number' ? position : file.pos;
      const into = toBytes(target);
      const n = Math.max(0, Math.min(length ?? into.byteLength - offset, into.byteLength - offset, all.byteLength - at));
      into.set(all.subarray(at, at + n), offset);
      if (typeof position !== 'number') file.pos = at + n;
      return n;
    },
    open(raw: string, ...rest: any[]): void {
      const cb = rest.pop();
      let fd = -1;
      viaCallback(() => { fd = fsMod.openSync(raw, rest[0]); }, (err) => cb?.(err, err ? undefined : fd));
    },
    close(fd: number, cb?: (err: Error | null) => void): void {
      viaCallback(() => fsMod.closeSync(fd), cb);
    },
    write(fd: number, data: any, ...rest: any[]): void {
      const cb = rest.pop();
      let n = 0;
      viaCallback(() => { n = fsMod.writeSync(fd, data, ...rest); }, (err) => cb?.(err, n, data));
    },
    read(fd: number, target: any, offset: number, length: number, position: number | null, cb: any): void {
      let n = 0;
      viaCallback(() => { n = fsMod.readSync(fd, target, offset, length, position); }, (err) => cb?.(err, n, target));
    },
    copyFileSync(srcRaw: string, dstRaw: string): void {
      if (!sw) return;
      const src = resolveReadPath(srcRaw);
      const bytes = src ? sw.readFileSync(src) : null;
      if (bytes === null) throw enoent(srcRaw);
      fsMod.writeFileSync(dstRaw, bytes);
    },
    appendFile(raw: string, data: any, optsOrCb?: any, maybeCb?: any): void {
      const opts = typeof optsOrCb === 'function' ? undefined : optsOrCb;
      viaCallback(() => fsMod.appendFileSync(raw, data, opts), typeof optsOrCb === 'function' ? optsOrCb : maybeCb);
    },
    copyFile(srcRaw: string, dstRaw: string, modeOrCb?: any, maybeCb?: any): void {
      viaCallback(() => fsMod.copyFileSync(srcRaw, dstRaw), typeof modeOrCb === 'function' ? modeOrCb : maybeCb);
    },
    rmSync(raw: string, options?: { recursive?: boolean; force?: boolean }): void {
      removeEntry(raw, Boolean(options?.recursive), Boolean(options?.force));
    },
    rm(raw: string, optsOrCb?: any, maybeCb?: any): void {
      const opts = typeof optsOrCb === 'function' ? undefined : optsOrCb;
      viaCallback(() => fsMod.rmSync(raw, opts), typeof optsOrCb === 'function' ? optsOrCb : maybeCb);
    },
    rmdirSync(raw: string, options?: { recursive?: boolean }): void {
      removeEntry(raw, Boolean(options?.recursive), false, true);
    },
    rmdir(raw: string, optsOrCb?: any, maybeCb?: any): void {
      const opts = typeof optsOrCb === 'function' ? undefined : optsOrCb;
      viaCallback(() => fsMod.rmdirSync(raw, opts), typeof optsOrCb === 'function' ? optsOrCb : maybeCb);
    },
    // Files don't change while the game runs: watching them (live reload of plugin settings) never reports anything
    watch() {
      const watcher: any = { on: () => watcher, once: () => watcher, close() {} };
      return watcher;
    },
    watchFile() {},
    unwatchFile() {},
    mkdirSync(raw: string): void {
      if (!sw) return;
      const p = mapWritePath(raw);
      if (p) {
        ensureDir(sw, p);
        dirCache.delete(pathMod.dirname(p));
        invalidateExistsCache();
      }
    },
    mkdir(raw: string, optsOrCb?: any, maybeCb?: (err: Error | null) => void): void {
      const cb = typeof optsOrCb === 'function' ? optsOrCb : maybeCb;
      try {
        fsMod.mkdirSync(raw);
        if (cb) setTimeout(() => cb(null), 0);
      } catch (e) {
        if (cb) setTimeout(() => cb(e as Error), 0);
      }
    },
    unlinkSync(raw: string): void {
      if (!sw) return;
      const p = mapWritePath(raw);
      if (!p) return;
      try {
        if (sw.statSync(p)) {
          sw.removeSync(p);
          dirCache.delete(pathMod.dirname(p));
          invalidateExistsCache();
        }
      } catch { /* ignore */ }
    },
    unlink(raw: string, cb?: (err: Error | null) => void): void {
      try {
        fsMod.unlinkSync(raw);
        if (cb) setTimeout(() => cb(null), 0);
      } catch (e) {
        if (cb) setTimeout(() => cb(e as Error), 0);
      }
    },
    renameSync(oldRaw: string, newRaw: string): void {
      if (!sw) return;
      const srcMapped = mapWritePath(oldRaw);
      const dst = mapWritePath(newRaw);
      if (!srcMapped || !dst) throw enoent(oldRaw);
      const src = resolveExistingSdPath(srcMapped) ?? srcMapped;
      if (src === dst) return;
      let srcStat: any = null;
      try { srcStat = sw.statSync(src); } catch { srcStat = null; }
      if (!srcStat) {
        // A save the game came with (www/save/): existsSync finds it, but it is not in our save folder yet.
        // Copy it and leave the game's own file alone. MZ moves the old save away before it writes the new one,
        // and an error there stopped the game (black screen).
        const shipped = fsMod.existsSync(oldRaw) ? resolveReadPath(oldRaw) : null;
        const bytes = shipped ? sw.readFileSync(shipped) : null;
        if (bytes === null) throw enoent(oldRaw);
        fsMod.writeFileSync(newRaw, bytes);
        return;
      }
      ensureDir(sw, pathMod.dirname(dst));
      let renamed = false;
      if (typeof (sw as any).renameSync === 'function') {
        try {
          try { if (sw.statSync(dst) !== null) sw.removeSync(dst); } catch { /* ignore */ }
          (sw as any).renameSync(src, dst);
          renamed = true;
        } catch {
          renamed = false;
        }
      }
      if (!renamed) {
        const bytes = sw.readFileSync(src);
        if (bytes === null) throw enoent(oldRaw);
        sw.writeFileSync(dst, bytes);
        try { sw.removeSync(src); } catch { /* ignore */ }
      }
      dirCache.delete(pathMod.dirname(src));
      dirCache.delete(pathMod.dirname(dst));
      invalidateExistsCache();
    },
    rename(oldRaw: string, newRaw: string, cb?: (err: Error | null) => void): void {
      try {
        fsMod.renameSync(oldRaw, newRaw);
        if (cb) setTimeout(() => cb(null), 0);
      } catch (e) {
        if (cb) setTimeout(() => cb(e as Error), 0);
      }
    },
    // { withFileTypes: true } gives Node's Dirent objects (isFile / isDirectory): plugins that list folders with
    // it failed with "item.isFile is not a function"
    readdirSync(raw: string, options?: string | { withFileTypes?: boolean } | null): any[] {
      if (!sw) return [];
      const p = resolveReadPath(raw);
      if (!p) return [];
      const dir = p.replace(/\/+$/, '');
      let rawNames: string[] = [];
      try { rawNames = sw.readDirSync(`${dir}/`) ?? []; } catch { return []; }
      const jpDirMap = jpVirtualNamesByDir.get(dir.toLowerCase());
      const names = jpDirMap
        ? rawNames.map((n) => jpDirMap.get(n.toLowerCase()) ?? n)
        : rawNames;
      if (!(options && typeof options === 'object' && options.withFileTypes)) return names;
      return rawNames.map((diskName, idx) => {
        const name = names[idx];
        let mode = S_IFREG;
        try { mode = sw.statSync(`${dir}/${diskName}`)?.mode ?? S_IFREG; } catch { /* keep: a file */ }
        const type = mode & 0o170000;
        return {
          name,
          parentPath: raw,
          path: raw,
          isFile: () => type === S_IFREG,
          isDirectory: () => type === S_IFDIR,
          isSymbolicLink: () => false,
          isBlockDevice: () => false,
          isCharacterDevice: () => false,
          isFIFO: () => false,
          isSocket: () => false,
        };
      });
    },
    readdir(raw: string, optsOrCb: any, maybeCb?: (err: Error | null, files: any[]) => void): void {
      const cb = typeof optsOrCb === 'function' ? optsOrCb : maybeCb;
      const opts = typeof optsOrCb === 'function' ? undefined : optsOrCb;
      if (typeof cb !== 'function') return;
      try {
        const files = fsMod.readdirSync(raw, opts);
        setTimeout(() => cb(null, files), 0);
      } catch (e) {
        setTimeout(() => cb(e as Error, []), 0);
      }
    },
    promises: {
      access: async (raw: string) => fsMod.accessSync(raw),
      stat: async (raw: string) => fsMod.statSync(raw),
      lstat: async (raw: string) => fsMod.lstatSync(raw),
      readFile: async (raw: string, opts?: any) => fsMod.readFileSync(raw, opts),
      writeFile: async (raw: string, data: any, opts?: any) => fsMod.writeFileSync(raw, data, opts),
      rename: async (oldRaw: string, newRaw: string) => fsMod.renameSync(oldRaw, newRaw),
      mkdir: async (raw: string, opts?: any) => fsMod.mkdirSync(raw, opts),
      readdir: async (raw: string, opts?: any) => fsMod.readdirSync(raw, opts),
      unlink: async (raw: string) => fsMod.unlinkSync(raw),
      appendFile: async (raw: string, data: any, opts?: any) => fsMod.appendFileSync(raw, data, opts),
      copyFile: async (srcRaw: string, dstRaw: string) => fsMod.copyFileSync(srcRaw, dstRaw),
      rm: async (raw: string, opts?: any) => fsMod.rmSync(raw, opts),
      rmdir: async (raw: string, opts?: any) => fsMod.rmdirSync(raw, opts),
    },
  };

  const quitGame = (): void => { if (typeof target.close === 'function') target.close(); else sw?.exit(); };
  const fakeWindow = {
    get width(): number { return (target.Graphics?.width as number) || 816; },
    set width(_v: number) {},
    get height(): number { return (target.Graphics?.height as number) || 624; },
    set height(_v: number) {},
    x: 0,
    y: 0,
    title: gameTitle,
    menu: null,
    isFullscreen: true,
    zoomLevel: 0,
    on() { return fakeWindow; },
    once() { return fakeWindow; },
    removeListener() { return fakeWindow; },
    removeAllListeners() { return fakeWindow; },
    minimize() {},
    maximize() {},
    unmaximize() {},
    restore() {},
    enterKioskMode() {},
    leaveKioskMode() {},
    toggleKioskMode() {},
    setMinimumSize() {},
    setMaximumSize() {},
    setResizable() {},
    setPosition() {},
    setShowInTaskbar() {},
    setProgressBar() {},
    setBadgeLabel() {},
    requestAttention() {},
    resizeBy() {},
    show() {},
    hide() {},
    focus() {},
    blur() {},
    close() { quitGame(); },
    reload() {},
    reloadIgnoringCache() {},
    showDevTools() {},
    closeDevTools() {},
    isDevToolsOpen() { return false; },
    enterFullscreen() {},
    leaveFullscreen() {},
    toggleFullscreen() {},
    setAlwaysOnTop() {},
    resizeTo() {},
    moveTo() {},
    moveBy() {},
  };

  // Detect custom NW.js launch arguments (e.g. OMORI's Riruka24.ini `Args=--<key>`).
  const nwArgv: string[] = [];
  if (sw) {
    for (const iniCand of [`${appRoot}/Riruka24.ini`, `${cleanWww}/Riruka24.ini`]) {
      try {
        const iniPath = resolveExistingSdPath(iniCand);
        const iniBytes = iniPath ? sw.readFileSync(iniPath) : null;
        if (iniBytes) {
          const iniText = decodeUtf8(new Uint8Array(iniBytes));
          const m = /^\s*Args\s*=\s*(.+)$/im.exec(iniText);
          if (m?.[1]?.trim()) {
            nwArgv.push(...m[1].trim().split(/\s+/).filter(Boolean));
            logFn?.(`[node-compat] loaded launch args from Riruka24.ini (${nwArgv.length} arg(s))`);
            break;
          }
        }
      } catch { /* ignore */ }
    }
    // Fallback if the user copied only `OMORI/www` without `Riruka24.ini`: detect `.OMORI` plugins
    const hasOmoriPlugins = (() => {
      try {
        const pDir = resolveExistingSdPath(`${cleanWww}/js/plugins`);
        const list = pDir ? sw.readDirSync(`${pDir}/`) : null;
        return Boolean(list && list.some((n) => /\.omori$/i.test(n)));
      } catch {
        return false;
      }
    })();
    if (hasOmoriPlugins) {
      if (nwArgv.length === 0) {
        // The decryption key lives in the player's own copy of the game; it is never shipped here.
        logFn?.('[node-compat] .OMORI plugins found but no Riruka24.ini: copy Riruka24.ini from the '
          + 'OMORI install folder next to www/ so the game can decrypt its files');
      }
      // OMORI's Permanent_Manager.load() calls async fs.readFile(LOCALAPPDATA + "/OMORI/CUTSCENE.json")
      // unconditionally on boot and throws an uncaught Error(err) when the file does not exist yet!
      const cutscenePath = `${cleanSaveDir}/OMORI/CUTSCENE.json`;
      if (!resolveExistingSdPath(cutscenePath)) {
        try {
          ensureDir(sw, `${cleanSaveDir}/OMORI`);
          sw.writeFileSync(cutscenePath, '{}');
        } catch { /* ignore */ }
      }
    }
  }

  const nwScreenBounds = { x: 0, y: 0, width: 1280, height: 720 };
  const nwScreenMod = {
    screens: [{ id: 0, bounds: nwScreenBounds, work_area: nwScreenBounds, scaleFactor: 1, isBuiltIn: true }],
    Init() { return nwScreenMod; },
    on() {},
    once() {},
    removeListener() {},
  };

  const nwGuiMod = {
    Window: {
      get: () => fakeWindow,
      open: (_url?: string, _opts?: any, cb?: (win: any) => void) => {
        if (typeof cb === 'function') {
          try { cb(fakeWindow); } catch { /* ignore */ }
        }
        return fakeWindow;
      },
    },
    App: {
      argv: nwArgv,
      fullArgv: nwArgv,
      dataPath: cleanSaveDir,
      quit: quitGame,
      closeAllWindows: quitGame,
      clearCache() {},
      registerGlobalHotKey() {},
      unregisterGlobalHotKey() {},
      on() {},
      once() {},
      removeListener() {},
      get manifest(): any {
        try { return JSON.parse(String(fsMod.readFileSync(`${appRoot}/package.json`, 'utf8')).replace(/^\uFEFF/, '')); } catch { return {}; }
      },
    },
    Shortcut: class { key: any; constructor(opts: any) { this.key = opts?.key; } on() {} },
    Screen: nwScreenMod,
    Menu: class { items: any[] = []; append(x: any) { this.items.push(x); } insert(x: any, i: number) { this.items.splice(i, 0, x); } remove(x: any) { this.items = this.items.filter((it) => it !== x); } popup() {} createMacBuiltin() {} },
    MenuItem: class { opts: any; constructor(opts: any) { this.opts = opts; } },
    Clipboard: { get: () => ({ get: () => '', set() {} }) },
    Shell: { openExternal() {}, openItem() {}, showItemInFolder() {} },
  };

  const fakeChild = (): any => {
    const stream = { on() {}, once() {}, pipe() {}, setEncoding() {}, write() {}, end() {} };
    return { on() {}, once() {}, unref() {}, kill() {}, stdin: stream, stdout: stream, stderr: stream };
  };
  const childProcessMod: Record<string, any> = {
    // exec(command, [options], [callback]) and execFile(file, [args], [options], [callback])
    exec(...args: any[]) {
      logFn?.(`[node-compat] ignored child_process.exec`);
      const cb = args.find((a) => typeof a === 'function');
      if (cb) setTimeout(() => cb(null, '', ''), 0);
      return fakeChild();
    },
    execFile(...args: any[]) { return childProcessMod.exec(...args); },
    execSync() {
      logFn?.(`[node-compat] ignored child_process.execSync`);
      return new MiniBuffer(0);
    },
    spawn() {
      logFn?.(`[node-compat] ignored child_process.spawn`);
      return fakeChild();
    },
  };

  // Complete safe Steamworks / Greenworks shim (used by Fear & Hunger, OrangeGreenworks, etc.)
  // Reports initAPI()=true so DRM/init checks pass while keeping Steam Cloud & Overlay disabled
  // so saves stay on SD card. Wrapped in a Proxy so any extra Steam method never throws TypeError.
  const greenworksBase: Record<string, any> = {
    init: () => true,
    initAPI: () => true,
    isSteamRunning: () => true,
    isGameOverlayEnabled: () => false,
    isCloudEnabled: () => false,
    isCloudEnabledForUser: () => false,
    enableCloud: () => {},
    getSteamId: () => ({
      screenName: 'Switch2',
      steamId: '0',
      accountId: 0,
      staticAccountId: '0',
      level: 1,
      isValid: () => false,
    }),
    getCurrentGameLanguage: () => 'english',
    getCurrentUILanguage: () => 'english',
    getNumberOfPlayers: (cb?: (n: number) => void) => { cb?.(1); },
    getNumberOfAchievements: () => 0,
    getAchievementNames: () => [],
    getAchievement: (_name: string, cb?: (achieved: boolean) => void) => { cb?.(false); },
    activateAchievement: (name: string, cb?: () => void) => {
      logFn?.(`[steam] achievement unlocked (offline): ${String(name)}`);
      cb?.();
    },
    clearAchievement: (_name: string, cb?: () => void) => { cb?.(); },
    saveTextToFile: (_name: string, _content: string, cb?: () => void) => { cb?.(); },
    readTextFromFile: (_name: string, _cb?: any, errCb?: (e: Error) => void) => {
      errCb?.(new Error('Steam Cloud disabled on Switch 2'));
    },
    deleteFile: (_name: string, cb?: () => void) => { cb?.(); },
    saveFilesToCloud: (_files: string[], cb?: () => void) => { cb?.(); },
    getCloudQuota: (cb?: (total: number, avail: number) => void) => { cb?.(0, 0); },
    isSubscribedApp: () => true,
    isDLCInstalled: () => false,
    getDLCCount: () => 0,
    setRichPresence: () => true,
    clearRichPresence: () => {},
    on: () => {},
    once: () => {},
    removeListener: () => {},
  };
  const greenworksMod = new Proxy(greenworksBase, {
    get(obj, prop) {
      if (prop in obj) return obj[prop as string];
      if (typeof prop === 'symbol' || prop === 'then' || prop === '__esModule') return undefined;
      return (...args: any[]) => {
        const last = args[args.length - 1];
        if (typeof last === 'function') {
          try { last(); } catch { /* ignore */ }
        }
        return false;
      };
    },
  });

  // Safe Discord RPC stub
  const discordRpcMod = {
    register() {},
    Client: class {
      on() { return this; }
      once() { return this; }
      login() { return Promise.resolve(this); }
      setActivity() { return Promise.resolve(); }
      clearActivity() { return Promise.resolve(); }
      destroy() { return Promise.resolve(); }
    },
  };

  // Minimal Node `os` shim
  const osMod = {
    EOL: '\n',
    platform: () => 'linux',
    arch: () => 'arm64',
    type: () => 'Switch2',
    release: () => '1.0.0',
    hostname: () => 'switch2',
    homedir: () => appRoot,
    tmpdir: () => `${appRoot}/tmp`,
    userInfo: () => ({ username: 'Switch2', uid: 1000, gid: 1000, shell: null, homedir: appRoot }),
    networkInterfaces: () => ({}),
    cpus: () => [{}, {}, {}, {}],
    totalmem: () => 4 * 1024 * 1024 * 1024,
    freemem: () => 2 * 1024 * 1024 * 1024,
  };

  // Minimal Node `events` EventEmitter shim
  class MiniEventEmitter {
    private _listeners = new Map<string, Array<(...a: any[]) => void>>();
    on(ev: string, fn: (...a: any[]) => void) {
      const list = this._listeners.get(ev) ?? [];
      list.push(fn);
      this._listeners.set(ev, list);
      return this;
    }
    addListener(ev: string, fn: (...a: any[]) => void) { return this.on(ev, fn); }
    once(ev: string, fn: (...a: any[]) => void) {
      const wrap = (...a: any[]) => { this.off(ev, wrap); fn(...a); };
      return this.on(ev, wrap);
    }
    off(ev: string, fn: (...a: any[]) => void) {
      const list = this._listeners.get(ev);
      if (list) this._listeners.set(ev, list.filter((f) => f !== fn));
      return this;
    }
    removeListener(ev: string, fn: (...a: any[]) => void) { return this.off(ev, fn); }
    removeAllListeners(ev?: string) {
      if (ev) this._listeners.delete(ev);
      else this._listeners.clear();
      return this;
    }
    emit(ev: string, ...args: any[]) {
      const list = this._listeners.get(ev);
      if (!list || list.length === 0) return false;
      for (const fn of list.slice()) fn(...args);
      return true;
    }
  }
  const eventsMod = Object.assign(MiniEventEmitter, { EventEmitter: MiniEventEmitter });

  // Minimal Node `stream` shim: plugins that only define or pipe streams (cloud saves, downloaders) load
  // instead of failing at require('stream'). Data moves synchronously; there is no real I/O behind it.
  class MiniStream extends MiniEventEmitter {
    pipe(dest: any) {
      this.on('data', (c: any) => dest?.write?.(c));
      this.on('end', () => dest?.end?.());
      return dest;
    }
  }
  class MiniReadable extends MiniStream {
    readable = true;
    push(chunk: any) {
      if (chunk === null) this.emit('end');
      else this.emit('data', chunk);
      return true;
    }
    read() { return null; }
    resume() { return this; }
    pause() { return this; }
    destroy(err?: Error) { if (err) this.emit('error', err); this.emit('close'); return this; }
    static from(items: Iterable<any>) {
      const r = new MiniReadable();
      setTimeout(() => { for (const it of items) r.push(it); r.push(null); }, 0);
      return r;
    }
  }
  class MiniWritable extends MiniStream {
    writable = true;
    _write(chunk: any, _enc: string, cb: (err?: Error | null) => void) { this.emit('data', chunk); cb(); }
    write(chunk: any, enc?: any, cb?: any) {
      const done = typeof enc === 'function' ? enc : cb;
      this._write(chunk, typeof enc === 'string' ? enc : 'utf8', (err) => { if (err) this.emit('error', err); done?.(err); });
      return true;
    }
    end(chunk?: any, enc?: any, cb?: any) {
      if (chunk !== undefined && typeof chunk !== 'function') this.write(chunk, enc);
      this.emit('finish');
      this.emit('end');
      const done = [chunk, enc, cb].find((f) => typeof f === 'function');
      done?.();
      return this;
    }
    destroy(err?: Error) { if (err) this.emit('error', err); this.emit('close'); return this; }
  }
  class MiniDuplex extends MiniWritable {
    readable = true;
    push(chunk: any) {
      if (chunk === null) this.emit('end');
      else this.emit('data', chunk);
      return true;
    }
  }
  class MiniTransform extends MiniDuplex {
    _transform(chunk: any, _enc: string, cb: (err?: Error | null, out?: any) => void) { cb(null, chunk); }
    _write(chunk: any, enc: string, cb: (err?: Error | null) => void) {
      this._transform(chunk, enc, (err, out) => {
        if (out !== undefined && out !== null) this.push(out);
        cb(err);
      });
    }
  }
  class MiniPassThrough extends MiniTransform {}
  const streamMod = Object.assign(MiniStream, {
    Stream: MiniStream, Readable: MiniReadable, Writable: MiniWritable, Duplex: MiniDuplex,
    Transform: MiniTransform, PassThrough: MiniPassThrough,
  });

  // Minimal Node `url` & `util` shims
  const urlMod = {
    parse(str: string) {
      try {
        const u = new URL(str, 'file:///');
        return { href: u.href, protocol: u.protocol, host: u.host, hostname: u.hostname, pathname: u.pathname, search: u.search, hash: u.hash };
      } catch {
        return { href: str, protocol: '', host: '', hostname: '', pathname: str, search: '', hash: '' };
      }
    },
    format(obj: any) { return typeof obj === 'string' ? obj : String(obj?.href || obj?.pathname || ''); },
    resolve(from: string, to: string) { return pathMod.join(pathMod.dirname(from), to); },
    // file paths <-> file: URLs (plugins that read local files through fetch / import of a file URL)
    pathToFileURL(p: string) {
      const abs = String(p ?? '').replace(/\\/g, '/');
      return new URL(`file://${abs.startsWith('/') ? '' : '/'}${abs.split('/').map(encodeURIComponent).join('/')}`);
    },
    fileURLToPath(u: string | URL) {
      const s = typeof u === 'string' ? u : String(u?.href ?? '');
      if (!s.startsWith('file:')) return s;
      return decodeURIComponent(s.replace(/^file:\/\/\/?/, '/'));
    },
    URL: globalThis.URL,
    URLSearchParams: globalThis.URLSearchParams,
  };
  const utilMod = {
    format(...args: any[]) { return args.map(String).join(' '); },
    inspect(v: any) { try { return JSON.stringify(v); } catch { return String(v); } },
    inherits(ctor: any, superCtor: any) {
      if (ctor && superCtor) {
        ctor.super_ = superCtor;
        Object.setPrototypeOf(ctor.prototype, superCtor.prototype);
      }
    },
  };
  const cryptoMod = {
    randomBytes(size: number) {
      const b = MiniBuffer.alloc(size);
      for (let i = 0; i < size; i++) b[i] = (Math.random() * 256) | 0;
      return b;
    },
    randomUUID() {
      const b = cryptoMod.randomBytes(16);
      b[6] = (b[6] & 0x0f) | 0x40;
      b[8] = (b[8] & 0x3f) | 0x80;
      const h = b.toString('hex');
      return `${h.slice(0, 8)}-${h.slice(8, 12)}-${h.slice(12, 16)}-${h.slice(16, 20)}-${h.slice(20, 32)}`;
    },
    createHash(algorithm: string) {
      const alg = String(algorithm || '').toLowerCase().replace('-', '');
      if (alg !== 'sha256') {
        throw new Error(`Unsupported hash algorithm: ${algorithm}`);
      }
      const chunks: Uint8Array[] = [];
      return {
        update(data: string | Uint8Array | ArrayBuffer, inputEncoding?: string) {
          chunks.push(toBytes(data, inputEncoding || 'utf8'));
          return this;
        },
        digest(encoding?: string): any {
          const all = chunks.length === 1 ? chunks[0] : MiniBuffer.concat(chunks);
          const digest = sha256Bytes(all);
          return encoding ? digest.toString(encoding) : digest;
        },
      };
    },
    createDecipheriv(algorithm: string, key: any, iv: any) {
      return createAesCtrStream(algorithm, key, iv, true);
    },
    createCipheriv(algorithm: string, key: any, iv: any) {
      return createAesCtrStream(algorithm, key, iv, false);
    },
  };

  // native zlib first (__drNative), the TypeScript inflater when it is missing or refuses the data
  const viaNative = (u: Uint8Array, mode: 'zlib' | 'raw' | 'gzip' | 'auto'): MiniBuffer | null => {
    const out = nativeInflate(u, mode);
    return out ? new MiniBuffer(out.buffer, out.byteOffset, out.byteLength) : null;
  };
  const deflated = (buf: any, opts: any, mode: 'zlib' | 'raw' | 'gzip'): MiniBuffer => {
    const level = typeof opts?.level === 'number' ? opts.level : 6;
    const out = nativeDeflate(toBytes(buf), level, mode);
    if (!out) throw new Error('zlib: compression is not available');
    return new MiniBuffer(out.buffer, out.byteOffset, out.byteLength);
  };
  const zlibMod = {
    inflateRawSync(buf: any): MiniBuffer {
      const u = toBytes(buf);
      return viaNative(u, 'raw') ?? inflateRawBytes(u);
    },
    inflateSync(buf: any): MiniBuffer {
      const u = toBytes(buf);
      return viaNative(u, 'zlib') ?? inflateZlibBytes(u);
    },
    gunzipSync(buf: any): MiniBuffer {
      const u = toBytes(buf);
      return viaNative(u, 'gzip') ?? gunzipBytes(u);
    },
    unzipSync(buf: any): MiniBuffer {
      const u = toBytes(buf);
      const n = viaNative(u, 'auto');
      if (n) return n;
      if (u.length >= 2 && u[0] === 0x1f && u[1] === 0x8b) return gunzipBytes(u);
      return inflateZlibBytes(u);
    },
    deflateSync(buf: any, opts?: any): MiniBuffer { return deflated(buf, opts, 'zlib'); },
    deflateRawSync(buf: any, opts?: any): MiniBuffer { return deflated(buf, opts, 'raw'); },
    gzipSync(buf: any, opts?: any): MiniBuffer { return deflated(buf, opts, 'gzip'); },
  };

  const bootTimeMs = typeof performance !== 'undefined' && typeof performance.now === 'function'
    ? performance.now()
    : Date.now();
  const hrtimeFn: any = (prev?: [number, number]): [number, number] => {
    const nowMs = (typeof performance !== 'undefined' && typeof performance.now === 'function'
      ? performance.now()
      : Date.now()) - bootTimeMs;
    const totalNs = Math.max(0, Math.floor(nowMs * 1e6));
    let sec = Math.floor(totalNs / 1e9);
    let nsec = totalNs - sec * 1e9;
    if (Array.isArray(prev) && prev.length === 2) {
      sec -= prev[0] | 0;
      nsec -= prev[1] | 0;
      if (nsec < 0) {
        sec -= 1;
        nsec += 1e9;
      }
    }
    return [sec, nsec];
  };
  hrtimeFn.bigint = () => {
    const [s, ns] = hrtimeFn();
    return BigInt(s) * 1000000000n + BigInt(ns);
  };

  const proc: Record<string, any> = {
    on: () => proc,
    once: () => proc,
    off: () => proc,
    removeListener: () => proc,
    removeAllListeners: () => proc,
    emit: () => false,
    exit: () => quitGame(),
    uptime: () => { const [s, ns] = hrtimeFn(); return s + ns / 1e9; },
    platform: 'switch2',
    arch: 'arm64',
    execPath: `${appRoot}/${exeName}`,
    env: {
      APPDATA: cleanSaveDir,
      LOCALAPPDATA: cleanSaveDir,
      HOME: appRoot,
      USERPROFILE: appRoot,
    },
    argv: [sw?.argv?.[0] || 'switch2-MV-loader.nro', ...nwArgv],
    cwd: () => appRoot,
    hrtime: hrtimeFn,
    mainModule: { filename: `${cleanWww}/index.html` },
    versions: { node: '18.0.0', nw: '0.29.4', 'node-webkit': '0.29.4', 'nw-flavor': 'normal' },
    nextTick: (fn: (...a: any[]) => void, ...args: any[]) => Promise.resolve().then(() => fn(...args)),
  };

  // CommonJS local module loader for game-shipped JS packages (e.g. OMORI's `./js/libs/js-yaml-master`)
  const cjsCache = new Map<string, { exports: any }>();

  function resolveCjsFile(baseDir: string, reqId: string): string | null {
    if (!sw) return null;
    const rawTarget = reqId.startsWith('sdmc:/')
      ? reqId
      : reqId.startsWith('/')
        ? `${cleanWww}${reqId}`
        : pathMod.join(baseDir, reqId);
    const tryFile = (cand: string): string | null => {
      const hit = resolveExistingSdPath(cand);
      if (!hit) return null;
      try {
        const st = sw.statSync(hit);
        if (st && ((st.mode ?? S_IFREG) & 0o170000) !== S_IFDIR) return hit;
      } catch { /* ignore */ }
      return null;
    };
    const direct = tryFile(rawTarget) || tryFile(`${rawTarget}.js`) || tryFile(`${rawTarget}.json`);
    if (direct) return direct;
    // Directory package resolution (`package.json` main -> `index.js`)
    const pkgJson = tryFile(`${rawTarget}/package.json`);
    if (pkgJson) {
      try {
        const bytes = sw.readFileSync(pkgJson);
        if (bytes) {
          const pkg = JSON.parse(decodeUtf8(new Uint8Array(bytes)));
          if (typeof pkg?.main === 'string' && pkg.main.trim()) {
            const mainCand = pathMod.join(rawTarget, pkg.main.trim());
            const mainHit = tryFile(mainCand) || tryFile(`${mainCand}.js`);
            if (mainHit) return mainHit;
          }
        }
      } catch { /* ignore */ }
    }
    return tryFile(`${rawTarget}/index.js`) || tryFile(`${rawTarget}/index.json`);
  }

  const loggedShims = new Set<string>();
  // A package by name, as in Node: node_modules/<name> in the module's folder and the folders above it, up to the
  // game's folder (the one with package.json; for MV that is the folder above www).
  function resolveNodeModule(baseDir: string, id: string): string | null {
    if (!id || id.includes('\\')) return null;
    const top = /\/www$/i.test(cleanWww) ? pathMod.dirname(cleanWww) : cleanWww;
    let dir = baseDir;
    for (let i = 0; i < 16; i++) {
      const hit = resolveCjsFile(dir, `node_modules/${id}`);
      if (hit) return hit;
      if (dir === top || dir.length <= top.length) break;
      const up = pathMod.dirname(dir);
      if (up === dir) break;
      dir = up;
    }
    return null;
  }

  const IGNORED_OPTIONAL_MODULES = new Set(['esprima', 'bufferutil', 'utf-8-validate']);

  function createScopedRequire(baseDir: string): any {
    const reqFn: any = (id: string) => {
      const cleanId = String(id ?? '').trim().replace(/^node:/i, '');
      const low = cleanId.toLowerCase();
      switch (low) {
        case 'fs': return fsMod;
        case 'fs/promises': return (fsMod as any).promises;
        case 'path': return pathMod;
        case 'nw.gui': return nwGuiMod;
        case 'child_process': return childProcessMod;
        case 'os': return osMod;
        case 'events': return eventsMod;
        case 'stream': return streamMod;
        case 'url': return urlMod;
        case 'util': return utilMod;
        case 'crypto': return cryptoMod;
        case 'zlib': return zlibMod;
        case 'buffer': return { Buffer: MiniBuffer };
        case 'process': return proc;
        case 'assert': {
          const assertFn: any = (v: unknown, msg?: string) => { if (!v) throw new Error(msg || 'Assertion failed'); };
          assertFn.ok = assertFn;
          assertFn.strictEqual = (a: unknown, b: unknown, msg?: string) => { if (a !== b) throw new Error(msg || `Expected ${String(a)} === ${String(b)}`); };
          assertFn.notStrictEqual = (a: unknown, b: unknown, msg?: string) => { if (a === b) throw new Error(msg || `Expected ${String(a)} !== ${String(b)}`); };
          assertFn.equal = (a: unknown, b: unknown, msg?: string) => { if (a != b) throw new Error(msg || `Expected ${String(a)} == ${String(b)}`); };
          assertFn.notEqual = (a: unknown, b: unknown, msg?: string) => { if (a == b) throw new Error(msg || `Expected ${String(a)} != ${String(b)}`); };
          assertFn.fail = (msg?: string) => { throw new Error(msg || 'Assertion failed'); };
          return assertFn;
        }
        case 'pixi.js': return target.PIXI || {};
      }
      if (low.includes('greenworks') || low.includes('steamworks')) {
        if (!loggedShims.has('steam')) {
          loggedShims.add('steam');
          logFn?.(`[node-compat] shimmed Steamworks/Greenworks: require('${cleanId}')`);
        }
        return greenworksMod;
      }
      if (low.includes('discord')) {
        if (!loggedShims.has('discord')) {
          loggedShims.add('discord');
          logFn?.(`[node-compat] shimmed Discord RPC: require('${cleanId}')`);
        }
        return discordRpcMod;
      }
      {
        const isPath = cleanId.startsWith('./') || cleanId.startsWith('../') || cleanId.startsWith('/') || cleanId.startsWith('sdmc:/');
        const resolved = isPath
          ? resolveCjsFile(baseDir, cleanId) ?? (baseDir !== cleanWww ? resolveCjsFile(cleanWww, cleanId) : null)
          : resolveNodeModule(baseDir, cleanId);
        if (resolved) {
          const cached = cjsCache.get(resolved);
          if (cached) return cached.exports;
          const modRecord = { id: resolved, filename: resolved, loaded: false, exports: {} as any };
          cjsCache.set(resolved, modRecord);
          try {
            const bytes = sw?.readFileSync(resolved);
            if (!bytes) throw enoent(resolved);
            const text = decodeUtf8(new Uint8Array(bytes)).replace(/^\uFEFF/, '');
            if (resolved.toLowerCase().endsWith('.json')) {
              modRecord.exports = JSON.parse(text);
            } else {
              const modDir = pathMod.dirname(resolved);
              const subReq = createScopedRequire(modDir);
              const fn = new Function('exports', 'require', 'module', '__filename', '__dirname', `${text}\n//# sourceURL=${resolved}`);
              fn(modRecord.exports, subReq, modRecord, resolved, modDir);
            }
            modRecord.loaded = true;
            return modRecord.exports;
          } catch (err) {
            cjsCache.delete(resolved);
            logFn?.(`[node-compat] error loading module '${cleanId}' (${resolved}): ${String(err)}`);
            throw err;
          }
        }
      }
      if (!IGNORED_OPTIONAL_MODULES.has(low) && !loggedShims.has(`unsup:${low}`)) {
        loggedShims.add(`unsup:${low}`);
        logFn?.(`[node-compat] unsupported require('${cleanId}')`);
      }
      return {};
    };
    reqFn.cache = cjsCache;
    reqFn.resolve = (id: string) => resolveCjsFile(baseDir, id) || id;
    return reqFn;
  }

  if (target.TextEncoder?.prototype && !target.TextEncoder.prototype.__drFixedEncode) {
    target.TextEncoder.prototype.__drFixedEncode = true;
    target.TextEncoder.prototype.encode = function (input?: string): Uint8Array {
      return encodeUtf8Safe(input ? String(input) : '');
    };
  }

  (nwGuiMod as any).process = proc;
  target.process = proc;
  target.Buffer = MiniBuffer;
  target.nw = nwGuiMod;
  target.require = createScopedRequire(cleanWww);
}
