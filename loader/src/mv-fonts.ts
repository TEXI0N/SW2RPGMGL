/** MV: finds and registers the game's fonts (gamefont.css, fonts folder, FontLoad). */
import type { AssetReader } from './assets';
import { declareFontFamily } from './browser-host';
import { log } from './log';
import { nativeInflate } from './native-zlib';
import { decodeWoff2, decodeWoffToSfnt, hasWoff2Decoder } from './woff';

/**
 * Parse `@font-face` declarations from a CSS file (e.g. `www/fonts/gamefont.css`).
 */
export function parseGameFontCss(css: string): Array<{ family: string; file: string }> {
  const out: Array<{ family: string; file: string }> = [];
  const stripped = css.replace(/\/\*[\s\S]*?\*\//g, '');
  const blockRe = /@font-face\s*\{([^}]*)\}/gi;
  let block: RegExpExecArray | null;
  while ((block = blockRe.exec(stripped)) !== null) {
    const body = block[1];
    const famMatch = /font-family\s*:\s*(?:"([^"]+)"|'([^']+)'|([^;,\n]+))/i.exec(body);
    const urlMatch = /url\s*\(\s*(?:"([^"]+)"|'([^']+)'|([^)]+))\s*\)/i.exec(body);
    const family = (famMatch?.[1] ?? famMatch?.[2] ?? famMatch?.[3] ?? '').trim();
    let url = (urlMatch?.[1] ?? urlMatch?.[2] ?? urlMatch?.[3] ?? '').trim();
    if (!family || !url) continue;
    url = url.replace(/^\.\//, '').replace(/^\/+/, '');
    const file = url.startsWith('fonts/') ? url : `fonts/${url}`;
    out.push({ family, file });
  }
  return out;
}

export interface FontLoadEntry {
  family: string;
  file?: string;
}

/**
 * Extract extra font family entries (with optional explicit file URLs) requested by
 * `FontLoad.js` in `www/js/plugins.js`, so shipped fonts bind to their exact file and
 * missing commercial/system fonts can be cleanly aliased.
 */
export function extractFontLoadEntries(pluginsSrc: string): FontLoadEntry[] {
  const entries: FontLoadEntry[] = [];
  const seen = new Set<string>();
  const addEntry = (family: string, file?: string) => {
    const cleanFam = family.trim();
    if (!cleanFam || seen.has(cleanFam)) return;
    seen.add(cleanFam);
    let cleanFile: string | undefined;
    if (file) {
      let u = file.trim().replace(/^\.\//, '').replace(/^\/+/, '');
      if (u) cleanFile = u.startsWith('fonts/') ? u : `fonts/${u}`;
    }
    entries.push({ family: cleanFam, file: cleanFile });
  };

  const entryRe = /"name"\s*:\s*"FontLoad"[^}]*"status"\s*:\s*true[^}]*"parameters"\s*:\s*(\{[\s\S]*?\})\s*\}/;
  const match = entryRe.exec(pluginsSrc);
  if (!match) return entries;
  try {
    const params = JSON.parse(match[1]) as Record<string, any>;
    // Pair numbered FontLoad params first: e.g. フォント名1 + フォントURL1, fontName1 + fontUrl1
    const urlBySuffix = new Map<string, string>();
    for (const [k, val] of Object.entries(params)) {
      if (typeof val !== 'string' || !val.trim()) continue;
      const mUrl = /(?:URL|Url|url|File|file|パス)(\d*)$/.exec(k);
      if (mUrl) urlBySuffix.set(mUrl[1] || '', val.trim());
    }
    for (const [k, val] of Object.entries(params)) {
      if (typeof val !== 'string') continue;
      const trimmed = val.trim();
      if (!trimmed) continue;
      if (trimmed.startsWith('[')) {
        try {
          const arr = JSON.parse(trimmed);
          for (const item of arr) {
            if (typeof item === 'string' && item.trim()) {
              if (item.trim().startsWith('{')) {
                const obj = JSON.parse(item);
                const name = obj.name || obj.family || obj.fontName;
                const url = obj.url || obj.file || obj.fontUrl || obj.src;
                if (typeof name === 'string' && name.trim()) {
                  addEntry(name, typeof url === 'string' ? url : undefined);
                }
              } else {
                addEntry(item);
              }
            }
          }
        } catch { /* ignore malformed JSON param */ }
      } else if (
        !trimmed.includes('/') &&
        !trimmed.includes('.') &&
        !/^(?:true|false|\d+)$/i.test(trimmed) &&
        trimmed.length <= 64
      ) {
        const mName = /(\d+)$/.exec(k);
        const pairedUrl = mName ? urlBySuffix.get(mName[1]) : urlBySuffix.get('');
        addEntry(trimmed, pairedUrl);
      }
    }
  } catch { /* ignore */ }
  return entries;
}

/**
 * Extract extra font family names requested by `FontLoad.js` in `www/js/plugins.js`
 * (if present), so missing system/commercial fonts can be cleanly aliased.
 */
export function extractFontLoadFamilies(pluginsSrc: string): string[] {
  return extractFontLoadEntries(pluginsSrc).map((e) => e.family);
}

const FONT_FILE_RE = /\.(?:ttf|otf|woff2?|ttc)$/i;

// Track Latin-only (<250 KB) registered font families and the game's best full Unicode/CJK fallback
// family so Bitmap.drawText can avoid tofu boxes on nx.js (which has no CSS per-glyph fallback chain).
export const smallLatinFontFamilies = new Set<string>();
export let fullUnicodeFallbackFamily: string | null = null;
// Kept from registerGameFonts so Graphics.loadFont(name, url) can register extra family names at runtime
let fontAssetReader: AssetReader | null = null;
const registeredFontFamilies = new Set<string>();

/** WOFF 1.0 font files as TTF/OTF (the text renderer draws boxes for WOFF); anything else unchanged. */
export function unpackWoffFont(bytes: ArrayBuffer, file: string): ArrayBuffer {
  if (bytes.byteLength >= 48 && new DataView(bytes).getUint32(0, false) === 0x774f4632) {
    const t0 = Date.now();
    const sfnt = decodeWoff2(bytes);
    log(sfnt
      ? `[fonts] WOFF2 unpacked: ${file} (${Math.round(bytes.byteLength / 1024)} KB -> ${Math.round(sfnt.byteLength / 1024)} KB in ${Date.now() - t0} ms)`
      : `[fonts] WOFF2 '${file}' not unpacked${hasWoff2Decoder() ? '' : ' (no decoder in this runtime)'}`);
    return sfnt ?? bytes;
  }
  if (bytes.byteLength < 44 || new DataView(bytes).getUint32(0, false) !== 0x774f4646) return bytes;
  try {
    const sfnt = decodeWoffToSfnt(bytes, (data) => {
      const out = nativeInflate(data, 'zlib');
      if (!out) throw new Error('inflate failed');
      return out;
    });
    if (sfnt) {
      log(`[fonts] WOFF unpacked: ${file}`);
      return sfnt;
    }
  } catch (err) {
    log(`[fonts] WOFF '${file}' not unpacked: ${String(err)}`);
  }
  return bytes;
}

/**
 * Runtime `Graphics.loadFont(name, url)`: register the game's font file under the family name the game
 * asks for (e.g. In Stars And Time loads 'default1' <- fonts/VCR_OSD_MONO_1.001.ttf and draws all text
 * with fontFace 'default1'). Without it the family is unknown and text falls back to a system font.
 */
export function registerFontFamilySync(family: string, url: string): boolean {
  const fam = String(family || '').trim();
  declareFontFamily(fam);
  if (!fam || registeredFontFamilies.has(fam) || !fontAssetReader) return false;
  const FontFaceCtor = (globalThis as any).FontFace;
  const fontSet = (globalThis as any).fonts;
  if (!FontFaceCtor || !fontSet?.add) return false;
  let rel = String(url || '').trim();
  try { rel = decodeURIComponent(rel); } catch { /* keep as is */ }
  rel = rel.replace(/^\.\//, '').replace(/^\/+/, '');
  try {
    const raw = fontAssetReader.readSync(rel);
    if (!raw) {
      log(`[fonts] loadFont '${fam}': file not found (${rel})`);
      return false;
    }
    const bytes = unpackWoffFont(raw, rel);
    fontSet.add(new FontFaceCtor(fam, bytes));
    registeredFontFamilies.add(fam);
    if (bytes.byteLength < 250_000) smallLatinFontFamilies.add(fam.toLowerCase());
    log(`[fonts] loadFont registered '${fam}' <- ${rel}`);
    return true;
  } catch (err) {
    log(`[fonts] loadFont '${fam}' (${rel}) failed: ${String(err)}`);
    return false;
  }
}

/**
 * Automatically discover and register all fonts shipped in the game's `www/fonts/`
 * directory + `www/fonts/gamefont.css` via nx.js's FontFace API.
 */
export async function registerGameFonts(assets: AssetReader): Promise<void> {
  smallLatinFontFamilies.clear();
  fullUnicodeFallbackFamily = null;
  fontAssetReader = assets;
  registeredFontFamilies.clear();
  (globalThis as any).__drUndeclaredFontFamilies = undefined;
  (globalThis as any).__drRegisterFontFamily = registerFontFamilySync;
  (globalThis as any).__drFontLog = log;

  const FontFaceCtor = (globalThis as any).FontFace;
  const fontSet = (globalThis as any).fonts;
  if (!FontFaceCtor || !fontSet?.add) {
    log('[fonts] FontFace API unavailable; using default font');
    return;
  }

  const entries: Array<{ family: string; file: string; stem?: boolean }> = [];
  // Families the game itself declares (gamefont.css, FontLoad); everything else only exists here.
  const declaredFamilies = new Set<string>(['gamefont']);
  const registeredFamilies = new Set<string>();
  const byteCache = new Map<string, ArrayBuffer>();

  // 1. Parse www/fonts/gamefont.css
  const cssBytes = await assets.read('fonts/gamefont.css');
  if (cssBytes) {
    const cssText = new TextDecoder().decode(cssBytes);
    for (const parsed of parseGameFontCss(cssText)) {
      entries.push(parsed);
      declaredFamilies.add(parsed.family.toLowerCase());
    }
  }

  // 2. Scan every font file in www/fonts/
  const fontFiles = assets.readDirSync('fonts').filter((f) => FONT_FILE_RE.test(f));
  for (const filename of fontFiles) {
    const stem = filename.replace(FONT_FILE_RE, '');
    if (stem) {
      entries.push({ family: stem, file: `fonts/${filename}`, stem: true });
    }
  }

  async function registerOne(family: string, file: string): Promise<boolean> {
    if (!family || registeredFamilies.has(family)) return false;
    try {
      let bytes = byteCache.get(file);
      if (!bytes) {
        const read = await assets.read(file);
        if (!read) return false;
        bytes = unpackWoffFont(read, file);
        byteCache.set(file, bytes);
      }
      const face = new FontFaceCtor(family, bytes);
      // In nx.js, FontFace loads synchronously in the constructor (face.load() is unimplemented).
      fontSet.add(face);
      registeredFamilies.add(family);
      registeredFontFamilies.add(family);
      if (bytes.byteLength < 250_000) {
        smallLatinFontFamilies.add(family.toLowerCase());
      } else if (!fullUnicodeFallbackFamily && family !== 'GameFont') {
        fullUnicodeFallbackFamily = family;
      }
      if (family === 'GameFont') gameFontSource = file;
      return true;
    } catch (err) {
      log(`[fonts] failed '${family}' (${file}): ${String(err)}`);
      return false;
    }
  }

  let gameFontSource: string | null = null;
  let firstLoadedFile: string | null = null;
  let preferredCjkFile: string | null = null;
  let preferredCjkFamily: string | null = null;

  for (const entry of entries) {
    const ok = await registerOne(entry.family, entry.file);
    if (ok) {
      if (!firstLoadedFile) firstLoadedFile = entry.file;
      if (
        !preferredCjkFile &&
        /(?:ship|mplus|noto|jp|cjk|gothic|mincho|meiryo|yu|hiragino|vl-)/i.test(entry.file)
      ) {
        preferredCjkFile = entry.file;
        preferredCjkFamily = entry.family;
      }
    }
  }
  if (preferredCjkFamily) {
    fullUnicodeFallbackFamily = preferredCjkFamily;
  }

  // 3. Ensure GameFont is always registered if any font file exists
  if (!registeredFamilies.has('GameFont') && firstLoadedFile) {
    await registerOne('GameFont', firstLoadedFile);
  }

  // 4. Register FontLoad.js families: use paired URL / matching shipped file first,
  //    falling back to CJK/default font only for unshipped commercial fonts (e.g. FOT-SkipStd-D).
  const fallbackFile = preferredCjkFile || firstLoadedFile;
  if (fallbackFile) {
    const pluginsBytes = await assets.read('js/plugins.js');
    if (pluginsBytes) {
      const pluginsText = new TextDecoder().decode(pluginsBytes);
      for (const fl of extractFontLoadEntries(pluginsText)) {
        declaredFamilies.add(fl.family.toLowerCase());
        if (registeredFamilies.has(fl.family)) continue;
        let bound = false;
        if (fl.file) {
          bound = await registerOne(fl.family, fl.file);
        }
        if (!bound) {
          const lowFam = fl.family.toLowerCase();
          const stemMatch = fontFiles.find((f) => {
            const stem = f.replace(FONT_FILE_RE, '').toLowerCase();
            return stem === lowFam || stem.startsWith(lowFam + '-') || stem.startsWith(lowFam + '_');
          });
          if (stemMatch) {
            bound = await registerOne(fl.family, `fonts/${stemMatch}`);
          }
        }
        if (!bound) {
          await registerOne(fl.family, fallbackFile);
        }
      }
    }
  }
  if (registeredFamilies.size > 0) {
    log(
      `[fonts] registered ${registeredFamilies.size} family(s)` +
      `${gameFontSource ? ` (GameFont <- ${gameFontSource})` : ''}`,
    );
  }
  // index.html may declare fonts too (inline <style> or another linked stylesheet).
  try {
    const htmlBytes = await assets.read('index.html');
    if (htmlBytes) {
      const html = new TextDecoder().decode(htmlBytes);
      const cssTexts: string[] = [];
      for (const m of html.matchAll(/<style[^>]*>([\s\S]*?)<\/style>/gi)) cssTexts.push(m[1]);
      for (const m of html.matchAll(/<link[^>]+href\s*=\s*["']([^"']+\.css)["']/gi)) {
        const href = m[1].replace(/^\.\//, '').replace(/^\/+/, '');
        if (href === 'fonts/gamefont.css') continue;
        const b = await assets.read(href);
        if (b) cssTexts.push(new TextDecoder().decode(b));
      }
      for (const css of cssTexts) {
        for (const m of css.matchAll(/@font-face\s*\{[^}]*?font-family\s*:\s*(?:"([^"]+)"|'([^']+)'|([^;,\n}]+))/gi)) {
          declaredFamilies.add(String(m[1] ?? m[2] ?? m[3] ?? '').trim().toLowerCase());
        }
      }
    }
  } catch { /* ignore */ }
  // File-name-only families the game never declares are drawn with the default font, as on PC.
  // The non-Latin glyph fallback family is ours, so it stays usable.
  const undeclared = new Set<string>();
  for (const e of entries) {
    const low = e.family.toLowerCase();
    if (e.stem && registeredFamilies.has(e.family) && !declaredFamilies.has(low) &&
        e.family !== fullUnicodeFallbackFamily) {
      undeclared.add(low);
    }
  }
  if (undeclared.size > 0) {
    (globalThis as any).__drUndeclaredFontFamilies = undeclared;
    log(`[fonts] not declared by the game, default font like on PC: ${[...undeclared].join(', ')}`);
  }
}
