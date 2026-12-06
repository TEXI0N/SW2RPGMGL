/**
 * Safe SD-card asset resolver for any RPG Maker MV `www/` folder.
 * Handles URI-encoded Japanese/Unicode paths and case-insensitive directory fallbacks.
 */
import type { SwitchApi } from './log';

export interface AssetReader {
  readonly wwwRoot: string;
  readonly jpMapCount: number;
  resolvePath(relPath: string): string | null;
  read(relPath: string): Promise<ArrayBuffer | null>;
  readSync(relPath: string): ArrayBuffer | null;
  exists(relPath: string): boolean;
  readDirSync(relDir: string): string[];
}

export function normalizeAssetRelPath(raw: string): string | null {
  let p = String(raw ?? '').trim();
  if (!p) return null;
  p = p.split('?')[0].split('#')[0];
  p = p.replace(/^romfs:\/+/i, '').replace(/^game:\/+/i, '').replace(/^\.\//, '');
  p = p.replace(/\\/g, '/').replace(/^\/+/, '');
  try {
    p = decodeURIComponent(p);
  } catch {
    /* keep raw if malformed percent encoding */
  }
  // `data/../dataEx/x.json` (TRP_ParticleMZ) -> `dataEx/x.json`; paths that leave the game folder stay refused
  const segs: string[] = [];
  for (const s of p.split('/')) {
    if (s.length === 0 || s === '.') continue;
    if (s === '..') {
      if (segs.length === 0) return null;
      segs.pop();
    } else if (s.includes(':')) return null;
    else segs.push(s);
  }
  if (segs.length === 0) return null;
  return segs.join('/');
}

export function createAssetReader(
  wwwRoot: string,
  fs: Pick<SwitchApi, 'readFile' | 'readFileSync' | 'statSync' | 'readDirSync'>,
): AssetReader {
  const cleanRoot = wwwRoot.replace(/\/+$/, '');
  const dirCache = new Map<string, Map<string, string>>();
  // Optional _jp_map.txt (FTP-safe ASCII filename mapping: <original UTF-8 relPath>\t<ascii relPath>)
  const jpFileMap = new Map<string, string>();
  const jpDirEntries = new Map<string, Set<string>>();

  function registerJpMapping(origRaw: string, asciiRaw: string) {
    const orig = normalizeAssetRelPath(origRaw);
    const ascii = normalizeAssetRelPath(asciiRaw);
    if (!orig || !ascii) return;
    jpFileMap.set(orig.toLowerCase(), ascii);
    const slash = orig.lastIndexOf('/');
    const dirKey = slash >= 0 ? orig.slice(0, slash).toLowerCase() : '';
    const fileName = slash >= 0 ? orig.slice(slash + 1) : orig;
    let set = jpDirEntries.get(dirKey);
    if (!set) {
      set = new Set<string>();
      jpDirEntries.set(dirKey, set);
    }
    set.add(fileName);
  }

  function loadJpMapFile(mapPath: string, stripWwwPrefix: boolean) {
    try {
      if (fs.statSync(mapPath) === null) return;
      const buf = fs.readFileSync(mapPath);
      if (!buf) return;
      const text = new TextDecoder().decode(buf instanceof Uint8Array ? buf : new Uint8Array(buf));
      for (const rawLine of text.split(/\r?\n/)) {
        const line = rawLine.trim();
        if (!line || line.startsWith('#')) continue;
        const tab = line.indexOf('\t');
        if (tab <= 0) continue;
        let orig = line.slice(0, tab).trim().replace(/\\/g, '/');
        let ascii = line.slice(tab + 1).trim().replace(/\\/g, '/');
        if (stripWwwPrefix) {
          // `www/img/a.png`, or `bin/www/img/a.png` from a map at the top of a game kept in bin/www
          orig = orig.replace(/^(?:[^/]+\/)*?www\/+/i, '');
          ascii = ascii.replace(/^(?:[^/]+\/)*?www\/+/i, '');
        }
        registerJpMapping(orig, ascii);
      }
    } catch {
      /* ignore if absent */
    }
  }

  loadJpMapFile(`${cleanRoot}/_jp_map.txt`, true);
  if (/\/www$/i.test(cleanRoot)) {
    const parentDir = cleanRoot.replace(/\/www$/i, '');
    loadJpMapFile(`${parentDir}/_jp_map.txt`, true);
    // games kept in a sub folder (A Simple Life: <game>/bin/www): the FTP patch puts the map at <game>
    const slash = parentDir.lastIndexOf('/');
    if (slash > 'sdmc:/'.length) loadJpMapFile(`${parentDir.slice(0, slash)}/_jp_map.txt`, true);
  }

  function resolveCaseInsensitive(rel: string): string | null {
    const segs = rel.split('/');
    let current = cleanRoot;
    for (const seg of segs) {
      const exact = `${current}/${seg}`;
      try {
        if (fs.statSync(exact) !== null) {
          current = exact;
          continue;
        }
      } catch {
        /* try dir scan */
      }
      let entries = dirCache.get(current);
      if (!entries) {
        entries = new Map<string, string>();
        try {
          const list = fs.readDirSync(`${current}/`);
          if (list) {
            for (const name of list) entries.set(name.toLowerCase(), name);
          }
        } catch {
          /* unreadable dir */
        }
        dirCache.set(current, entries);
      }
      const matched = entries.get(seg.toLowerCase());
      if (!matched) return null;
      current = `${current}/${matched}`;
    }
    return current;
  }

  // rel (lower case) -> full path, or null for "not there". Every lookup cost one or more statSync calls on the
  // SD card (and a missing file a directory scan). "Not there" is only kept for folders a game never writes to;
  // saves, config files and the like can appear later.
  const resolved = new Map<string, string | null>();
  const READ_ONLY_DIRS = /^(img|audio|movies|fonts|effects|icon|js)\//;
  function remember(key: string, full: string | null): string | null {
    if (full !== null || READ_ONLY_DIRS.test(key)) {
      if (resolved.size > 50000) resolved.clear();
      resolved.set(key, full);
    }
    return full;
  }

  function resolvePath(relPath: string): string | null {
    const rel = normalizeAssetRelPath(relPath);
    if (!rel) return null;
    const key = rel.toLowerCase();
    const known = resolved.get(key);
    if (known !== undefined) return known;
    return remember(key, resolveUncached(rel));
  }

  function resolveUncached(rel: string): string | null {
    const mappedAscii = jpFileMap.get(rel.toLowerCase());
    if (mappedAscii) {
      const mappedFull = `${cleanRoot}/${mappedAscii}`;
      try {
        if (fs.statSync(mappedFull) !== null) return mappedFull;
      } catch {
        /* fall through */
      }
    }
    const direct = `${cleanRoot}/${rel}`;
    try {
      if (fs.statSync(direct) !== null) return direct;
    } catch {
      /* fall through */
    }
    return resolveCaseInsensitive(rel);
  }

  function readDirSync(relDir: string): string[] {
    const rel = normalizeAssetRelPath(relDir);
    const dirKey = (rel ?? '').toLowerCase();
    const dirPath = rel ? resolvePath(rel) : cleanRoot;
    const result: string[] = [];
    if (dirPath) {
      try {
        const list = fs.readDirSync(`${dirPath.replace(/\/+$/, '')}/`);
        if (list) result.push(...list);
      } catch {
        /* ignore */
      }
    }
    const extra = jpDirEntries.get(dirKey);
    if (extra) {
      const seen = new Set(result.map((s) => s.toLowerCase()));
      for (const name of extra) {
        if (!seen.has(name.toLowerCase())) {
          result.push(name);
          seen.add(name.toLowerCase());
        }
      }
    }
    return result;
  }

  return {
    wwwRoot: cleanRoot,
    get jpMapCount() {
      return jpFileMap.size;
    },
    resolvePath,
    readDirSync,
    async read(relPath: string): Promise<ArrayBuffer | null> {
      const rel = normalizeAssetRelPath(relPath);
      if (!rel) return null;
      const key = rel.toLowerCase();
      const known = resolved.get(key);
      if (known === null) return null; // known to be missing: no read that fails a frame later
      if (known) {
        try {
          const bytes = await fs.readFile(known);
          if (bytes !== null) return bytes;
        } catch { /* gone: look again below */ }
        resolved.delete(key);
      }
      const mappedAscii = jpFileMap.get(rel.toLowerCase());
      if (mappedAscii) {
        try {
          const bytes = await fs.readFile(`${cleanRoot}/${mappedAscii}`);
          if (bytes !== null) return bytes;
        } catch {
          /* fallback */
        }
      }
      const direct = `${cleanRoot}/${rel}`;
      try {
        const bytes = await fs.readFile(direct);
        if (bytes !== null) {
          remember(key, direct);
          return bytes;
        }
      } catch {
        /* fallback */
      }
      const other = resolveCaseInsensitive(rel);
      if (!other || other === direct) {
        remember(key, null);
        return null;
      }
      try {
        const bytes = await fs.readFile(other);
        remember(key, bytes !== null ? other : null);
        return bytes;
      } catch {
        return null;
      }
    },
    readSync(relPath: string): ArrayBuffer | null {
      const resolved = resolvePath(relPath);
      if (!resolved) return null;
      try {
        return fs.readFileSync(resolved);
      } catch {
        return null;
      }
    },
    exists(relPath: string): boolean {
      return resolvePath(relPath) !== null;
    },
  };
}
