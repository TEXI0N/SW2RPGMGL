/**
 * Atomic SD-card save manager for Universal Switch 2 RPG Maker MV Loader.
 * Supports:
 *   - config.rpgsave (slot -1)
 *   - global.rpgsave (slot 0)
 *   - file1.rpgsave .. fileN.rpgsave
 *   - UTA_CommonSave.js (common.rpgsave)
 *   - Any plugin-chained `StorageManager.localFilePath(id)` (SoundTest, achievements, YEP_SaveCore, etc.)
 *
 * Uses exact PC LZString-base64 `.rpgsave` format so PC saves can be copied
 * directly into `sdmc:/switch/switch2-MV-loader/<game-folder>/save/` and back!
 */
import { ensureDir, log, type SwitchApi } from './log';

function fallbackSlotFilename(id: unknown): string {
  if (id === -1) return 'config.rpgsave';
  if (id === 0) return 'global.rpgsave';
  if (typeof id === 'number' && Number.isInteger(id) && id > 0) return `file${id}.rpgsave`;
  const safe = String(id ?? 'custom').replace(/[^A-Za-z0-9._-]/g, '_');
  return `custom_${safe}.rpgsave`;
}

/**
 * Native LZString Base64 codec (nxjs-switch2/source/lz-switch.h). It returns undefined when it cannot or should
 * not handle the input; the game's own code then does it. Must run before anything else wraps the LZString
 * functions (RetryBattle snapshot, profiler), so that those still see every call.
 */
export function installNativeSaveCodec(codec: any): boolean {
  const native = (globalThis as any).__drNative;
  if (
    !codec || codec.__drNativeLzWired ||
    typeof codec.compressToBase64 !== 'function' || typeof codec.decompressFromBase64 !== 'function' ||
    typeof native?.lzStringCompressBase64 !== 'function' || typeof native?.lzStringDecompressBase64 !== 'function'
  ) return false;
  const nativeCompress = native.lzStringCompressBase64;
  const nativeDecompress = native.lzStringDecompressBase64;
  // Compare results instead of looking at the source: other LZString versions, or plugins that encrypt saves,
  // have a different format and stay untouched.
  try {
    for (const sample of ['{"a":1}', `[null,{"名前":"セーブ é","n":${'12,'.repeat(90)}0}]`, '\u0000\uffff\ud83d\ude00x']) {
      const packed = codec.compressToBase64(sample);
      if (nativeCompress(sample) !== packed || nativeDecompress(packed) !== sample) {
        log('[saves] save codec of this game differs from stock MV; native codec not used');
        return false;
      }
    }
  } catch (err) {
    log(`[saves] native codec check failed: ${String(err)}`);
    return false;
  }
  codec.__drNativeLzWired = true;
  const origComp = codec.compressToBase64.bind(codec);
  codec.compressToBase64 = (input: any) => {
    if (typeof input === 'string') {
      try {
        const out = nativeCompress(input);
        if (typeof out === 'string') return out;
      } catch { /* use the game's encoder */ }
    }
    return origComp(input);
  };
  const origDec = codec.decompressFromBase64.bind(codec);
  codec.decompressFromBase64 = (input: any) => {
    if (typeof input === 'string') {
      try {
        const out = nativeDecompress(input);
        if (typeof out === 'string') return out;
      } catch { /* use the game's decoder */ }
    }
    return origDec(input);
  };
  log('[saves] native C++ LZString Base64 codec enabled');
  return true;
}

export function installSdSaves(
  runtime: Record<string, any>,
  sw: SwitchApi,
  saveDir: string,
): void {
  const manager = runtime.StorageManager;
  const codec = runtime.LZString;
  if (!manager || !codec) {
    log('[saves] StorageManager or LZString unavailable');
    return;
  }

  const cleanDir = saveDir.replace(/\/+$/, '');
  ensureDir(sw, cleanDir);

  const origLocalFilePath: ((id: any) => string) | null =
    typeof manager.localFilePath === 'function' ? manager.localFilePath : null;

  manager.isLocalMode = () => true;
  manager.localFileDirectoryPath = () => `${cleanDir}/`;

  const filePath = (name: string) => `${cleanDir}/${name}`;
  const cleanDirPrefix = `${cleanDir.toLowerCase()}/`;
  const resolveSlotPath = (id: any): string => {
    if (origLocalFilePath) {
      try {
        const p = origLocalFilePath.call(manager, id);
        if (typeof p === 'string' && p.length > 0) {
          const norm = p.replace(/\\/g, '/');
          // Preserve plugin subdirectories already rooted inside cleanDir (e.g. CoffinAndyLeyley/)
          if (norm.toLowerCase().startsWith(cleanDirPrefix)) {
            const sub = norm.slice(cleanDir.length + 1).split('/').filter((s) => s && s !== '.' && s !== '..');
            if (sub.length > 0) return filePath(sub.join('/'));
          }
          // Otherwise normalize basename so all writes stay safely inside cleanDir
          const base = norm.split('/').pop();
          if (base) return filePath(base);
        }
      } catch {
        /* fall through to fallback */
      }
    }
    return filePath(fallbackSlotFilename(id));
  };
  const isGlobalSavePath = (resolvedPath: string): boolean =>
    resolvedPath.toLowerCase().endsWith('/global.rpgsave');

  const readText = (path: string): string | null => {
    try {
      const buf = sw.readFileSync(path);
      return buf ? new TextDecoder().decode(buf) : null;
    } catch {
      return null;
    }
  };
  const existsFile = (path: string): boolean => {
    try { return sw.statSync(path) !== null; } catch { return false; }
  };
  const removeFile = (path: string): void => {
    try {
      if (sw.statSync(path) !== null) sw.removeSync(path);
    } catch { /* ignore */ }
  };

  installNativeSaveCodec(codec);

  const unpackSave = (raw: string | null): { ok: boolean; isJson: boolean } => {
    if (raw === null || raw.trim().length === 0) return { ok: false, isJson: false };
    try {
      const dec = codec.decompressFromBase64(raw);
      if (typeof dec !== 'string' || dec.length === 0) return { ok: false, isJson: false };
      try {
        JSON.parse(dec);
        return { ok: true, isJson: true };
      } catch {
        return { ok: true, isJson: false };
      }
    } catch {
      return { ok: false, isJson: false };
    }
  };

  // Recover any interrupted journal or temp write left by an unexpected power loss.
  // Verify the main save actually decompresses (and parses as JSON whenever the backup is JSON)
  // before discarding `.journal`, so a half-written truncated `.rpgsave` restores the good backup.
  try {
    const entries = sw.readDirSync(`${cleanDir}/`) ?? [];
    for (const entry of entries) {
      if (entry.endsWith('.journal')) {
        const origName = entry.slice(0, -'.journal'.length);
        const origPath = filePath(origName);
        const journalPath = filePath(entry);
        const origData = existsFile(origPath) ? readText(origPath) : null;
        const journalData = readText(journalPath);
        const jCheck = unpackSave(journalData);
        const oCheck = unpackSave(origData);
        const origValid = oCheck.ok && (!jCheck.isJson || oCheck.isJson);
        if (!origValid && journalData !== null && journalData.trim().length > 0 && (jCheck.ok || origData === null || origData.trim().length === 0)) {
          sw.writeFileSync(origPath, journalData);
          log(`[saves] restored journal for ${origName} (main save missing or truncated)`);
        }
        removeFile(journalPath);
        log(`[saves] recovered journal for ${origName}`);
      }
    }
    for (const entry of sw.readDirSync(`${cleanDir}/`) ?? []) {
      if (entry.endsWith('.tmp')) {
        const origName = entry.slice(0, -'.tmp'.length);
        const origPath = filePath(origName);
        const tmpPath = filePath(entry);
        if (!existsFile(origPath)) {
          const tmpData = readText(tmpPath);
          if (!unpackSave(tmpData).ok || tmpData === null) continue; // not a finished save: maybe a plugin's own file
          sw.writeFileSync(origPath, tmpData);
          log(`[saves] restored completed .tmp for ${origName}`);
        }
        removeFile(tmpPath);
      }
    }
  } catch { /* ignore */ }

  const ensuredDirs = new Set<string>([cleanDir]);
  const atomicWrite = (path: string, content: string): void => {
    const slash = path.lastIndexOf('/');
    if (slash > 0) {
      const dir = path.slice(0, slash);
      if (!ensuredDirs.has(dir)) {
        ensureDir(sw, dir);
        ensuredDirs.add(dir);
      }
    }
    const hasRename = typeof (sw as any).renameSync === 'function';
    const tmp = `${path}.tmp`;
    const journal = `${path}.journal`;
    const hadPrev = existsFile(path);
    if (hasRename) {
      try {
        sw.writeFileSync(tmp, content);
        if (hadPrev) {
          removeFile(journal);
          (sw as any).renameSync(path, journal);
        }
        (sw as any).renameSync(tmp, path);
        if (hadPrev) removeFile(journal);
        return;
      } catch {
        removeFile(tmp);
      }
    }
    if (hadPrev) {
      const prev = readText(path);
      if (prev !== null) sw.writeFileSync(journal, prev);
    }
    sw.writeFileSync(path, content);
    if (hadPrev) removeFile(journal);
  };

  let globalCache: string | null | undefined = undefined;
  const slotCache = new Map<string, string | null>();
  const setSlotCache = (path: string, val: string | null) => {
    if (slotCache.has(path)) slotCache.delete(path);
    else if (slotCache.size >= 64) {
      const oldest = slotCache.keys().next().value;
      if (oldest !== undefined) slotCache.delete(oldest);
    }
    slotCache.set(path, val);
  };

  // Keep plugin-chained localFilePath intact (SoundTest.rpgsave, achievements.rpgsave, etc.)
  manager.localFilePath = (id: any) => resolveSlotPath(id);

  manager.save = (id: any, json: string) => {
    const targetPath = resolveSlotPath(id);
    const compressed = codec.compressToBase64(json);
    atomicWrite(targetPath, compressed);
    if (isGlobalSavePath(targetPath)) globalCache = json;
    setSlotCache(targetPath, json);
  };
  manager.saveToLocalFile = manager.save;

  manager.load = (id: any) => {
    const targetPath = resolveSlotPath(id);
    const isGlobal = isGlobalSavePath(targetPath);
    if (isGlobal && globalCache !== undefined) return globalCache;
    if (slotCache.has(targetPath)) return slotCache.get(targetPath)!;
    const raw = readText(targetPath);
    const decoded = raw === null ? null : codec.decompressFromBase64(raw);
    if (isGlobal) globalCache = decoded;
    setSlotCache(targetPath, decoded);
    return decoded;
  };
  manager.loadFromLocalFile = manager.load;

  manager.exists = (id: any) => existsFile(resolveSlotPath(id));
  manager.localFileExists = manager.exists;

  manager.remove = (id: any) => {
    const targetPath = resolveSlotPath(id);
    removeFile(targetPath);
    if (isGlobalSavePath(targetPath)) globalCache = null;
    slotCache.delete(targetPath);
  };
  manager.removeLocalFile = manager.remove;

  manager.backup = (id: any) => {
    const p = resolveSlotPath(id);
    const raw = readText(p);
    if (raw !== null) {
      const slash = p.lastIndexOf('/');
      if (slash > 0) ensureDir(sw, p.slice(0, slash));
      sw.writeFileSync(`${p}.bak`, raw);
    }
  };
  manager.backupExists = (id: any) => existsFile(`${resolveSlotPath(id)}.bak`);
  manager.cleanBackup = (id: any) => removeFile(`${resolveSlotPath(id)}.bak`);
  manager.restoreBackup = (id: any) => {
    const p = resolveSlotPath(id);
    const bak = readText(`${p}.bak`);
    if (bak !== null) {
      atomicWrite(p, bak);
      removeFile(`${p}.bak`);
      slotCache.delete(p);
      if (isGlobalSavePath(p)) globalCache = undefined;
    }
  };

  // UTA_CommonSave.js shared unlocks / recollection mode (used by many Japanese MV games)
  const commonPath = filePath('common.rpgsave');
  manager.localFilePathCommonSave = () => commonPath;
  manager.saveCommonSave = (json: string) => {
    const compressed = codec.compressToBase64(json);
    atomicWrite(commonPath, compressed);
    setSlotCache(commonPath, json);
  };
  manager.loadCommonSave = () => {
    if (slotCache.has(commonPath)) return slotCache.get(commonPath)!;
    const raw = readText(commonPath);
    const decoded = raw === null ? null : codec.decompressFromBase64(raw);
    setSlotCache(commonPath, decoded);
    return decoded;
  };
  manager.existsCommonSave = () => existsFile(commonPath);
  manager.removeCommonSave = () => {
    removeFile(commonPath);
    slotCache.delete(commonPath);
  };

  log(`[saves] SD-card saves mounted at ${cleanDir}`);
}
