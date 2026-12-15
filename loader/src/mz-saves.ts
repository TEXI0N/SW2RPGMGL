/**
 * MZ saves (StorageManager in rmmz_managers.js):
 * - Saving renames the old file to "<file>_", writes the new one, then deletes the backup. Power loss or a
 *   forced exit during the write left a cut-off save next to a good backup, which MZ never reads. At start,
 *   a backup whose save is missing, empty or does not unpack is put back.
 * - Every save is packed (and every load unpacked) with pako in JavaScript, slow without a JIT for big
 *   saves. The native CompressionStream / DecompressionStream write and read the same zlib data (saves
 *   stay readable on PC and the other way round); pako is used when they fail.
 */
import { nativeDeflate, nativeInflate } from './native-zlib';
import { getSwitch } from './log';

type LogFn = (msg: string) => void;

async function runStream(stream: any, input: Uint8Array): Promise<Uint8Array> {
  const writer = stream.writable.getWriter();
  const writing = writer.write(input).then(() => writer.close());
  const reader = stream.readable.getReader();
  const chunks: Uint8Array[] = [];
  let total = 0;
  for (;;) {
    const { done, value } = await reader.read();
    if (done) break;
    const c = value instanceof Uint8Array ? value : new Uint8Array(value);
    chunks.push(c);
    total += c.length;
  }
  await writing;
  const out = new Uint8Array(total);
  let at = 0;
  for (const c of chunks) {
    out.set(c, at);
    at += c.length;
  }
  return out;
}

/** Bytes as a "binary string" (one char per byte), what pako's { to: 'string' } gives. */
export function bytesToBinaryString(bytes: Uint8Array): string {
  if (bytes.length >= 64) {
    const native = (globalThis as any).__drNative?.bytesToBinaryString;
    if (typeof native === 'function') {
      try {
        const res = native(bytes);
        if (typeof res === 'string') return res;
      } catch { /* fall back to JS */ }
    }
  }
  const parts: string[] = [];
  for (let i = 0; i < bytes.length; i += 8192) {
    parts.push(String.fromCharCode.apply(null, bytes.subarray(i, i + 8192) as unknown as number[]));
  }
  return parts.join('');
}

export function binaryStringToBytes(s: string): Uint8Array {
  if (s.length >= 64) {
    const native = (globalThis as any).__drNative?.binaryStringToBytes;
    if (typeof native === 'function') {
      try {
        const res = native(s);
        if (res instanceof Uint8Array) return res;
      } catch { /* fall back to JS */ }
    }
  }
  const out = new Uint8Array(s.length);
  for (let i = 0; i < s.length; i++) out[i] = s.charCodeAt(i) & 0xff;
  return out;
}

export function installMzNativeSaveZip(runtime: Record<string, any>, log?: LogFn): boolean {
  const SM = runtime.StorageManager;
  const CS = (globalThis as any).CompressionStream;
  const DS = (globalThis as any).DecompressionStream;
  const native = (globalThis as any).__drNative;
  const hasNativeZlib = typeof native?.zlibDeflate === 'function' && typeof native?.zlibInflate === 'function';
  const hasStreams = typeof CS === 'function' && typeof DS === 'function';

  // Accelerate pako.deflate / pako.inflate directly via native C++ zlib when available, so save
  // plugins that wrap or replace StorageManager.jsonToZip/zipToJson (e.g. VisuMZ_1_SaveCore)
  // still get native save/load speed instead of pure-JS pako on --jitless V8.
  let pakoPatched = false;
  const pako = runtime.pako;
  if (hasNativeZlib && pako && !pako.__drNativeZlib && typeof pako.deflate === 'function' && typeof pako.inflate === 'function') {
    pako.__drNativeZlib = true;
    const origDeflate = pako.deflate;
    const origInflate = pako.inflate;
    let loggedPako = false;
    pako.deflate = function (data: any, opts?: any) {
      if (
        (!opts || (!opts.raw && !opts.gzip && !opts.dictionary && !opts.chunkSize && opts.windowBits === undefined)) &&
        (typeof data === 'string' || data instanceof Uint8Array || ArrayBuffer.isView(data))
      ) {
        try {
          const t0 = performance.now();
          const level = typeof opts?.level === 'number' ? opts.level : 6;
          if (typeof data === 'string' && opts?.to === 'string' && typeof native?.zlibDeflateUtf8ToLatin1 === 'function') {
            const out = native.zlibDeflateUtf8ToLatin1(data, level);
            if (typeof out === 'string') {
              if (!loggedPako && data.length >= 4096) {
                loggedPako = true;
                log?.(`[mz-saves] pako.deflate native single-step (${data.length} -> ${out.length} bytes in ${(performance.now() - t0).toFixed(0)}ms)`);
              }
              return out;
            }
          }
          const input = typeof data === 'string'
            ? new TextEncoder().encode(data)
            : data instanceof Uint8Array
              ? data
              : new Uint8Array(data.buffer, data.byteOffset, data.byteLength);
          const packed = nativeDeflate(input, level, 'zlib');
          if (packed) {
            const out = opts?.to === 'string' ? bytesToBinaryString(packed) : packed;
            if (!loggedPako && input.byteLength >= 4096) {
              loggedPako = true;
              log?.(`[mz-saves] pako.deflate native (${input.byteLength} -> ${packed.byteLength} bytes in ${(performance.now() - t0).toFixed(0)}ms)`);
            }
            return out;
          }
        } catch { /* fall back to JS pako */ }
      }
      return origDeflate.apply(this, arguments);
    };
    pako.inflate = function (data: any, opts?: any) {
      if (
        (!opts || (!opts.raw && !opts.dictionary && !opts.chunkSize && opts.windowBits === undefined)) &&
        (typeof data === 'string' || data instanceof Uint8Array || ArrayBuffer.isView(data))
      ) {
        try {
          if (typeof data === 'string' && opts?.to === 'string' && typeof native?.zlibInflateLatin1ToUtf8 === 'function') {
            const out = native.zlibInflateLatin1ToUtf8(data);
            if (typeof out === 'string') return out;
          }
          const input = typeof data === 'string'
            ? binaryStringToBytes(data)
            : data instanceof Uint8Array
              ? data
              : new Uint8Array(data.buffer, data.byteOffset, data.byteLength);
          const unpacked = nativeInflate(input, 'auto');
          if (unpacked) {
            return opts?.to === 'string' ? new TextDecoder().decode(unpacked) : unpacked;
          }
        } catch { /* fall back to JS pako */ }
      }
      return origInflate.apply(this, arguments);
    };
    pakoPatched = true;
  }

  if (!SM || SM.__drNativeZip || (!hasNativeZlib && !hasStreams)) return pakoPatched;
  const origZip = SM.jsonToZip;
  const origUnzip = SM.zipToJson;
  // only the stock versions (a plugin with its own format is left alone)
  if (typeof origZip !== 'function' || !/pako\.deflate/.test(String(origZip)) ||
    typeof origUnzip !== 'function' || !/pako\.inflate/.test(String(origUnzip))) return pakoPatched;
  SM.__drNativeZip = true;
  let logged = false;
  SM.jsonToZip = async function (this: any, json: string) {
    try {
      const t0 = performance.now();
      let zip: string | null = null;
      if (typeof native?.zlibDeflateUtf8ToLatin1 === 'function') {
        const fast = native.zlibDeflateUtf8ToLatin1(json, 1);
        if (typeof fast === 'string') zip = fast;
      }
      if (zip === null) {
        const input = new TextEncoder().encode(json);
        // level 1 like MZ's pako call; the stream when the runtime has no zlib helper
        const packed = nativeDeflate(input, 1, 'zlib') ?? await runStream(new CS('deflate'), input);
        zip = bytesToBinaryString(packed);
      }
      if (zip.length >= 50000) console.warn('Save data is too big.');
      if (!logged) {
        logged = true;
        log?.(`[mz-saves] saves packed natively (${json.length} -> ${zip.length} bytes in ${(performance.now() - t0).toFixed(0)}ms)`);
      }
      return zip;
    } catch {
      return origZip.call(this, json);
    }
  };
  SM.zipToJson = async function (this: any, zip: string) {
    if (!zip) return 'null';
    try {
      if (typeof native?.zlibInflateLatin1ToUtf8 === 'function') {
        const fast = native.zlibInflateLatin1ToUtf8(zip);
        if (typeof fast === 'string') return fast;
      }
      const bytes = binaryStringToBytes(zip);
      return new TextDecoder().decode(nativeInflate(bytes, 'zlib') ?? await runStream(new DS('deflate'), bytes));
    } catch {
      return origUnzip.call(this, zip);
    }
  };
  return true;
}

/** Puts back "<save>_" backups whose save is missing, empty or does not unpack. Returns the names restored. */
export function recoverMzSaveBackups(saveDir: string, pako: any, log?: LogFn, swOverride?: any): string[] {
  const sw: any = swOverride ?? getSwitch();
  if (!sw?.readDirSync || !sw?.readFileSync || !sw?.writeFileSync) return [];
  const dir = saveDir.replace(/\/+$/, '');
  let entries: string[] = [];
  try { entries = sw.readDirSync(`${dir}/`) ?? []; } catch { return []; }
  const restored: string[] = [];
  for (const entry of entries) {
    if (!/\.rmmzsave_$/i.test(entry)) continue;
    const name = entry.slice(0, -1);
    const savePath = `${dir}/${name}`;
    const backupPath = `${dir}/${entry}`;
    let save: ArrayBuffer | null = null;
    try { save = sw.readFileSync(savePath); } catch { save = null; }
    let good = Boolean(save && save.byteLength > 0);
    if (good && typeof pako?.inflate === 'function') {
      try {
        pako.inflate(new TextDecoder().decode(save as ArrayBuffer), { to: 'string' });
      } catch {
        // Also accept raw-binary zlib saves written directly as Uint8Array by custom save plugins
        try {
          const rawBytes = save instanceof Uint8Array ? save : new Uint8Array(save as ArrayBuffer);
          const rawOut = nativeInflate(rawBytes, 'auto') ?? pako.inflate(rawBytes);
          good = Boolean(rawOut && rawOut.length > 0);
        } catch {
          good = false;
        }
      }
    }
    if (good) continue;
    try {
      const backup = sw.readFileSync(backupPath);
      if (!backup || backup.byteLength === 0) continue;
      sw.writeFileSync(savePath, backup);
      try { sw.removeSync?.(backupPath); } catch { /* MZ replaces it on the next save */ }
      restored.push(name);
      log?.(`[mz-saves] ${name} was cut off (power loss / forced exit while saving): restored from its backup`);
    } catch (err) {
      log?.(`[mz-saves] could not restore ${name} from its backup: ${String(err)}`);
    }
  }
  return restored;
}
