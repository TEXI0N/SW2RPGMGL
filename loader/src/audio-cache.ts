/** Decoded sound effects kept in memory, so a repeated SE is not read and decoded (FFmpeg) again. */
const MAX_CACHE_BYTES = 96 * 1024 * 1024;
const MAX_ENTRY_BYTES = 16 * 1024 * 1024;
const MAX_DURATION_SEC = 15; // SE / ME, not music

export class DecodedAudioCache<T extends { totalTime: number; bytes: number }> {
  private map = new Map<string, T>();
  private bytes = 0;

  get(key: string): T | undefined {
    const hit = this.map.get(key);
    if (hit) { // most recently used goes last
      this.map.delete(key);
      this.map.set(key, hit);
    }
    return hit;
  }

  put(key: string, entry: T): void {
    if (!(entry.totalTime > 0) || entry.totalTime > MAX_DURATION_SEC || entry.bytes > MAX_ENTRY_BYTES) return;
    const old = this.map.get(key);
    if (old) {
      this.bytes -= old.bytes;
      this.map.delete(key);
    }
    for (const [oldestKey, oldest] of this.map) {
      if (this.bytes + entry.bytes <= MAX_CACHE_BYTES) break;
      this.bytes -= oldest.bytes;
      this.map.delete(oldestKey);
    }
    this.map.set(key, entry);
    this.bytes += entry.bytes;
  }
}

export function decodedBytes(buffer: any, totalTime: number): number {
  const channels = Number(buffer?.numberOfChannels) || 2;
  const length = Number(buffer?.length) || Math.ceil(totalTime * 44100);
  return channels * length * 4;
}

interface MzSound {
  buffer: any;
  totalTime: number;
  bytes: number;
  sampleRate: number;
  loopStart: number;
  loopLength: number;
}

/**
 * MZ: every AudioManager.playSe makes a new WebAudio, which reads and decodes the file again. Finished
 * decodes are reused, and sounds asked for while the same file is still loading wait for that load.
 * The stock _onDecode runs for every instance, so loop points, listeners and plugin hooks work as usual.
 */
export function installMzAudioCache(runtime: any, log: (msg: string) => void): boolean {
  const P = runtime.WebAudio?.prototype;
  if (!P || P.__drAudioCache) return false;
  const src = (fn: any) => (typeof fn === 'function' ? Function.prototype.toString.call(fn) : '');
  if (
    !src(P._startXhrLoading).includes('_onXhrLoad') || !src(P._onXhrLoad).includes('_updateBuffer') ||
    !src(P._decodeAudioData).includes('_onDecode') || typeof P._onDecode !== 'function' ||
    typeof P._onError !== 'function'
  ) return false;
  P.__drAudioCache = true;

  type Load = { url: string; waiters: any[]; sampleRate: number; loopStart: number; loopLength: number };
  const cache = new DecodedAudioCache<MzSound>();
  const loading = new Map<string, Load>();
  const owners = new WeakMap<object, Load>();
  let loggedHit = false;

  const origStart = P._startXhrLoading;
  const origDecode = P._decodeAudioData;
  const origOnDecode = P._onDecode;
  const origOnError = P._onError;

  const apply = (inst: any, sound: MzSound) => {
    inst._isLoaded = true;
    inst._sampleRate = sound.sampleRate;
    inst._loopStart = sound.loopStart;
    inst._loopLength = sound.loopLength;
    origOnDecode.call(inst, sound.buffer);
  };
  const finish = (owner: any): Load | undefined => {
    const load = owners.get(owner);
    if (!load) return undefined;
    owners.delete(owner);
    if (loading.get(load.url) === load) loading.delete(load.url);
    return load;
  };
  // The first load failed: the others try on their own, as the stock code would have done.
  const loadAlone = (load: Load | undefined) => {
    for (const w of load?.waiters ?? []) origStart.call(w, load!.url);
  };

  P._startXhrLoading = function (url: string) {
    loadAlone(finish(this)); // this instance started another file before its first one was done
    const hit = cache.get(url);
    if (hit) {
      if (!loggedHit) {
        loggedHit = true;
        log('[mz-audio] decoded SE cache active (first repeated sound)');
      }
      // Not right away: _startLoading resets the instance after this call, and play() comes after that.
      void Promise.resolve().then(() => apply(this, hit));
      return;
    }
    const current = loading.get(url);
    if (current) {
      current.waiters.push(this);
      return;
    }
    const load: Load = { url, waiters: [], sampleRate: 0, loopStart: 0, loopLength: 0 };
    loading.set(url, load);
    owners.set(this, load);
    return origStart.call(this, url);
  };
  P._decodeAudioData = function () {
    // Loop tags are read by now. A sound destroyed while it decodes has them cleared.
    const load = owners.get(this);
    if (load) {
      load.sampleRate = this._sampleRate || 0;
      load.loopStart = this._loopStart || 0;
      load.loopLength = this._loopLength || 0;
    }
    return origDecode.apply(this, arguments as any);
  };
  P._onDecode = function (buffer: any) {
    const load = finish(this);
    const res = origOnDecode.apply(this, arguments as any);
    if (load) {
      const totalTime = Number(buffer?.duration) || 0;
      const sound: MzSound = {
        buffer, totalTime, bytes: decodedBytes(buffer, totalTime),
        sampleRate: load.sampleRate, loopStart: load.loopStart, loopLength: load.loopLength,
      };
      cache.put(load.url, sound);
      for (const w of load.waiters) {
        try { apply(w, sound); } catch (err) { log(`[mz-audio] ${load.url}: ${String(err)}`); }
      }
    }
    return res;
  };
  P._onError = function () {
    const load = finish(this);
    try {
      return origOnError.apply(this, arguments as any);
    } finally {
      loadAlone(load);
    }
  };
  log('[mz-audio] decoded SE cache enabled (96 MB)');
  return true;
}
