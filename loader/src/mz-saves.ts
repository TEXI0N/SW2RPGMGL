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
  if (!SM || SM.__drNativeZip || typeof CS !== 'function' || typeof DS !== 'function') return false;
  const origZip = SM.jsonToZip;
  const origUnzip = SM.zipToJson;
  // only the stock versions (a plugin with its own format is left alone)
  if (typeof origZip !== 'function' || !/pako\.deflate/.test(String(origZip)) ||
    typeof origUnzip !== 'function' || !/pako\.inflate/.test(String(origUnzip))) return false;
  SM.__drNativeZip = true;
  let logged = false;
  SM.jsonToZip = async function (this: any, json: string) {
    try {
      const t0 = performance.now();
      const input = new TextEncoder().encode(json);
      // level 1 like MZ's pako call; the stream when the runtime has no zlib helper
      const packed = nativeDeflate(input, 1, 'zlib') ?? await runStream(new CS('deflate'), input);
      const zip = bytesToBinaryString(packed);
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
        good = false;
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
