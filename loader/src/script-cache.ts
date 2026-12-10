/**
 * Prepared game scripts kept on the SD card between starts (MV / MZ).
 *
 * Before a game script runs, the loader rewrites it (string-table folding of obfuscated plugins, fixes for
 * known plugins, ...). For big plugins that is the slowest part of a game's start in jitless V8 (an obfuscated
 * 725 KB Live2D plugin: ~460 ms). The rewritten text only depends on the script file, the loader build and a
 * few per-game settings, so it is stored once and read back on later starts.
 *
 * - Stored: scripts whose preparation took SCRIPT_CACHE_MIN_MS or more (smaller ones are faster to prepare
 *   than to look up).
 * - Used only when the script file is byte-identical (SHA-256), and the loader bundle (any rebuild), version,
 *   engine, skipped plugins and the native-script mode are the same; otherwise it is prepared and stored again.
 * - Location: <game folder>/sw2rpgmgl-cache/ (next to sw2rpgmgl.json; safe to delete). One file per script,
 *   named after its path, so a changed game or loader overwrites the old entries instead of adding new ones.
 */
import { ensureDir, log, type SwitchApi } from './log';
import { decodeUtf8Safe, encodeUtf8Safe } from './node-compat';

export const SCRIPT_CACHE_MIN_MS = 20;
const INDEX_FILE = 'index.json';

type CacheFs = Pick<SwitchApi, 'readFileSync' | 'writeFileSync' | 'statSync' | 'mkdirSync'>;

interface CacheEntry {
  /** SHA-256 of the script file */
  h: string;
  /** cached file name in the cache folder */
  f: string;
  /** prepared with the native-script mode on */
  n: boolean;
  /** preparation time in ms when it was stored */
  ms: number;
}

/** SHA-256 (native) as hex, or null when the runtime has no native helper. */
export function sha256Hex(bytes: Uint8Array): string | null {
  const fn = (globalThis as any).__drNative?.sha256;
  if (typeof fn !== 'function') return null;
  const out = new Uint8Array(32);
  try {
    if (!fn(bytes, out)) return null;
  } catch {
    return null;
  }
  let s = '';
  for (let i = 0; i < 32; i++) s += (out[i] < 16 ? '0' : '') + out[i].toString(16);
  return s;
}

export class PreparedScriptCache {
  hits = 0;
  savedMs = 0;
  stored = 0;
  private entries: Record<string, CacheEntry> = Object.create(null);
  private dirty = false;

  constructor(private readonly fs: CacheFs, readonly dir: string, private readonly salt: string) {
    try {
      const raw = fs.readFileSync(`${dir}/${INDEX_FILE}`);
      if (raw) {
        const index = JSON.parse(decodeUtf8Safe(new Uint8Array(raw)));
        if (index && index.salt === salt && index.entries && typeof index.entries === 'object') {
          this.entries = Object.assign(Object.create(null), index.entries);
        } else {
          this.dirty = true; // another loader build or other settings: rebuilt as scripts are prepared
        }
      }
    } catch { /* no cache yet, or unreadable: start empty */ }
  }

  /** The prepared text stored for this exact script file, or null. */
  lookup(path: string, bytes: Uint8Array, nativeGlobal: boolean): string | null {
    const e = this.entries[path];
    if (!e || e.n !== nativeGlobal) return null;
    const h = sha256Hex(bytes);
    if (!h || h !== e.h) return null;
    try {
      const raw = this.fs.readFileSync(`${this.dir}/${e.f}`);
      if (!raw) return null;
      const text = decodeUtf8Safe(new Uint8Array(raw));
      this.hits++;
      this.savedMs += e.ms;
      return text;
    } catch {
      return null;
    }
  }

  /** Keeps a prepared script that was slow to prepare. */
  store(path: string, bytes: Uint8Array, prepared: string | null, ms: number, nativeGlobal: boolean): void {
    if (prepared === null || ms < SCRIPT_CACHE_MIN_MS) return;
    const h = sha256Hex(bytes);
    const pathHash = sha256Hex(encodeUtf8Safe(path));
    if (!h || !pathHash) return;
    const data = encodeUtf8Safe(prepared);
    // a lone surrogate would not survive UTF-8: such a script is simply prepared every time
    if (decodeUtf8Safe(data) !== prepared) return;
    const f = `${pathHash.slice(0, 24)}.js`;
    try {
      ensureDir(this.fs, this.dir);
      this.fs.writeFileSync(`${this.dir}/${f}`, data);
    } catch {
      return;
    }
    this.entries[path] = { h, f, n: nativeGlobal, ms: Math.round(ms) };
    this.stored++;
    this.dirty = true;
  }

  /** Writes the index after the game's scripts have loaded. */
  flush(): void {
    if (!this.dirty) return;
    try {
      ensureDir(this.fs, this.dir);
      this.fs.writeFileSync(`${this.dir}/${INDEX_FILE}`, JSON.stringify({ salt: this.salt, entries: this.entries }));
      this.dirty = false;
    } catch (e) {
      log(`[scripts] could not save the prepared-script cache: ${String(e)}`);
    }
  }
}

/**
 * The cache for one game, or null when it cannot be used (no native SHA-256, loader bundle unreadable).
 * `bundlePath`: the running loader bundle (romfs:/main.js or romfs:/mz-main.js); its hash ties the cache to this build.
 */
export function createScriptCache(
  fs: CacheFs,
  gameDir: string,
  engine: 'mv' | 'mz',
  bundlePath: string,
  version: string,
  skipPlugins?: string[],
): PreparedScriptCache | null {
  let buildId: string | null = null;
  try {
    const bundle = fs.readFileSync(bundlePath);
    buildId = bundle ? sha256Hex(new Uint8Array(bundle)) : null;
  } catch { /* ignore */ }
  if (!buildId) {
    log(`[scripts] prepared-script cache off (${sha256Hex(new Uint8Array(1)) ? `cannot read ${bundlePath}` : 'no native SHA-256'})`);
    return null;
  }
  const skip = Array.isArray(skipPlugins) ? skipPlugins.map((s) => String(s).trim().toLowerCase()).sort().join(',') : '';
  const salt = [version, engine, buildId.slice(0, 32), skip].join('|');
  return new PreparedScriptCache(fs, `${gameDir.replace(/\/+$/, '')}/sw2rpgmgl-cache`, salt);
}
