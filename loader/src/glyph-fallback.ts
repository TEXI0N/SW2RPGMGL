/**
 * Per-character font fallback for canvas text (MV / MZ).
 *
 * The Switch canvas draws a whole string with one font and shows a box for every character that font does
 * not have. On PC the browser quietly takes such characters from another font. Here every game font's
 * character table (cmap) is read when it is registered; when text is drawn or measured, runs of characters
 * the font lacks are drawn with the Switch system font ("system-ui", Latin + Japanese) instead; characters that
 * one lacks too (Korean, Chinese only in Simplified or Traditional) come from the Switch's other built-in fonts,
 * loaded the first time such a character is drawn. The rest of the text keeps the game font, and alignment,
 * maxWidth and measureText stay consistent.
 * Example: the full-width yen sign "￥" used as a currency in a game whose only font is Latin/Korean.
 */

type LogFn = (msg: string) => void;

interface Coverage {
  bmp: Uint8Array; // one bit per BMP code point
  astral: Array<[number, number]>; // covered ranges above U+FFFF
}

const coverageByFamily = new Map<string, Coverage>();
const FALLBACK_FAMILY = 'system-ui';
/** Families added to the font set (lower case): any other one is drawn with the system font. */
const knownFamilies = new Set<string>();
const SYSTEM_FAMILIES = new Set(['system-ui', 'sans-serif', 'serif', 'monospace', 'cursive', 'fantasy']);

function familyKey(family: unknown): string {
  return String(family ?? '').replace(/["']/g, '').trim().toLowerCase();
}

/**
 * Characters the font `primary` has. A family the font set does not know (a PC font such as "Segoe UI Symbol")
 * or a generic one is drawn with the Switch system font, so its characters are the system font's.
 */
function coverageOf(primary: string): Coverage | undefined {
  const cov = coverageByFamily.get(primary);
  if (cov) return cov;
  if (!SYSTEM_FAMILIES.has(primary) && knownFamilies.has(primary)) return undefined;
  if (!SYSTEM_FAMILIES.has(primary) && !systemFontSet) return undefined; // no font set (tests): unknown
  return standardFontCoverage() ?? undefined;
}

function newCoverage(): Coverage {
  return { bmp: new Uint8Array(8192), astral: [] };
}

function setBmpRange(cov: Coverage, start: number, end: number): void {
  for (let c = Math.max(0, start); c <= Math.min(end, 0xffff); c++) cov.bmp[c >> 3] |= 1 << (c & 7);
}

/** Characters the font maps to a real glyph, from its cmap (format 4 and 12). Null when unreadable. */
export function readFontCoverage(data: ArrayBuffer | ArrayBufferView): Coverage | null {
  try {
    const u8 = data instanceof ArrayBuffer
      ? new Uint8Array(data)
      : new Uint8Array(data.buffer, data.byteOffset, data.byteLength);
    const dv = new DataView(u8.buffer, u8.byteOffset, u8.byteLength);
    let base = 0;
    if (dv.getUint32(0) === 0x74746366) base = dv.getUint32(12); // 'ttcf': first font of the collection
    const numTables = dv.getUint16(base + 4);
    let cmap = -1;
    for (let i = 0; i < numTables; i++) {
      const rec = base + 12 + i * 16;
      if (dv.getUint32(rec) === 0x636d6170) { cmap = dv.getUint32(rec + 8); break; } // 'cmap'
    }
    if (cmap < 0) return null;
    const n = dv.getUint16(cmap + 2);
    let best = -1;
    let bestScore = -1;
    for (let i = 0; i < n; i++) {
      const rec = cmap + 4 + i * 8;
      const platform = dv.getUint16(rec);
      const encoding = dv.getUint16(rec + 2);
      const sub = cmap + dv.getUint32(rec + 4);
      const format = dv.getUint16(sub);
      let score = -1;
      if (format === 12 && (platform === 3 || platform === 0)) score = 3;
      else if (format === 4 && platform === 3 && (encoding === 1 || encoding === 10)) score = 2;
      else if (format === 4 && platform === 0) score = 1;
      if (score > bestScore) { bestScore = score; best = sub; }
    }
    if (best < 0) return null;
    const cov = newCoverage();
    const format = dv.getUint16(best);
    if (format === 12) {
      const groups = dv.getUint32(best + 12);
      for (let i = 0; i < groups; i++) {
        const g = best + 16 + i * 12;
        const start = dv.getUint32(g);
        const end = dv.getUint32(g + 4);
        const startGlyph = dv.getUint32(g + 8);
        const from = startGlyph === 0 ? start + 1 : start; // glyph 0 is "missing"
        if (from > end) continue;
        if (from <= 0xffff) setBmpRange(cov, from, Math.min(end, 0xffff));
        if (end > 0xffff) cov.astral.push([Math.max(from, 0x10000), end]);
      }
    } else {
      const segX2 = dv.getUint16(best + 6);
      const ends = best + 14;
      const starts = ends + segX2 + 2;
      const deltas = starts + segX2;
      const offsets = deltas + segX2;
      for (let s = 0; s < segX2 / 2; s++) {
        const end = dv.getUint16(ends + s * 2);
        const start = dv.getUint16(starts + s * 2);
        const delta = dv.getUint16(deltas + s * 2);
        const roAddr = offsets + s * 2;
        const ro = dv.getUint16(roAddr);
        for (let c = start; c <= end && c !== 0xffff; c++) {
          let gid: number;
          if (ro === 0) gid = (c + delta) & 0xffff;
          else {
            const at = roAddr + ro + (c - start) * 2;
            if (at + 2 > u8.byteLength) continue;
            const raw = dv.getUint16(at);
            gid = raw === 0 ? 0 : (raw + delta) & 0xffff;
          }
          if (gid !== 0) cov.bmp[c >> 3] |= 1 << (c & 7);
        }
      }
    }
    return cov;
  } catch {
    return null;
  }
}

/**
 * Remembers which characters `family` has. nx.js draws a family with the first font added under that name
 * (findFont), so a later font of the same family changes nothing: the first one counts. (A game that loads
 * two fonts as 'rmmz-mainfont' draws with the first; merging both said "has everything" and boxes stayed.)
 */
export function registerFontCoverage(family: string, data: ArrayBuffer | ArrayBufferView): void {
  const key = familyKey(family);
  if (key) addKnownFamily(key);
  if (!key || key === FALLBACK_FAMILY || key === 'sans-serif' || coverageByFamily.has(key)) return;
  const cov = readFontCoverage(data);
  if (cov) coverageByFamily.set(key, cov);
}

function covers(cov: Coverage, cp: number): boolean {
  if (cp <= 0xffff) return (cov.bmp[cp >> 3] & (1 << (cp & 7))) !== 0;
  for (const [a, b] of cov.astral) if (cp >= a && cp <= b) return true;
  return false;
}

/** Non-printing control characters never need another font. */
function isControl(cp: number): boolean {
  return cp < 0x20 || cp === 0xfeff;
}

/** Printable whitespace: stays in the primary font when covered, falls back to system-ui when missing (avoids .notdef boxes). */
function isSpace(cp: number): boolean {
  return cp === 0x20 || cp === 0xa0 || cp === 0x3000 || (cp >= 0x2000 && cp <= 0x200f);
}

function isBlank(cp: number): boolean {
  return isControl(cp) || isSpace(cp);
}

interface ParsedFont { prefix: string; primary: string; }
const parsedFontCache = new Map<string, ParsedFont | null>();

/** A family is in the font set now: which family of a font list draws may have changed. */
function addKnownFamily(key: string): void {
  if (knownFamilies.has(key)) return;
  knownFamilies.add(key);
  parsedFontCache.clear();
}

/** "italic bold 28px "GameFont", sans-serif" -> prefix "italic bold 28px ", primary family "gamefont". */
export function parseCanvasFont(font: string): ParsedFont | null {
  const cached = parsedFontCache.get(font);
  if (cached !== undefined) return cached;
  const m = /^(.*?\d+(?:\.\d+)?(?:px|pt|em|rem|%)(?:\s*\/\s*\S+)?\s+)(.+)$/.exec(String(font ?? '').trim());
  let parsed: ParsedFont | null = null;
  if (m) {
    // nx.js draws with the first family of the list that is in the font set (findFont): "Segoe UI, Verdana,
    // rmmz-twfont, sans-serif" is drawn with rmmz-twfont, so that font's characters count, not the system font's.
    const families = m[2].split(',').map((f) => f.replace(/["']/g, '').trim().toLowerCase()).filter(Boolean);
    let inSet: Set<string> | null = null; // families in the font set itself (also ones added before our hook)
    const fontSet = (globalThis as any).fonts ?? (globalThis as any).document?.fonts;
    if (fontSet && typeof fontSet[Symbol.iterator] === 'function') {
      inSet = new Set();
      try { for (const face of fontSet) { const k = familyKey(face?.family); if (k) inSet.add(k); } } catch { /* ignore */ }
    }
    const loaded = families.find((f) => knownFamilies.has(f) || coverageByFamily.has(f) || SYSTEM_FAMILIES.has(f)
      || Boolean(inSet && inSet.has(f)));
    parsed = { prefix: m[1], primary: loaded ?? families[0] ?? '' };
  }
  if (parsedFontCache.size >= 64) parsedFontCache.clear();
  parsedFontCache.set(font, parsed);
  return parsed;
}

/** Characters that look alike: a missing one is drawn as the first of these the font has. */
const LOOKALIKES: Record<number, number[]> = {
  0xffe5: [0xa5], 0xa5: [0xffe5], 0xffe0: [0xa2], 0xffe1: [0xa3], 0xffe6: [0x20a9],
  0x2015: [0x2014, 0x2013, 0x2d], 0x2014: [0x2015, 0x2013, 0x2d], 0x2013: [0x2014, 0x2d], 0x2212: [0x2d],
  0x2500: [0x2015, 0x2014, 0x2d], 0x301c: [0xff5e, 0x7e], 0xff5e: [0x301c, 0x7e],
  0x2764: [0x2665], 0x2665: [0x2764], 0x2661: [0x2665, 0x2764],
  0x2018: [0x27], 0x2019: [0x27], 0x201c: [0x22], 0x201d: [0x22], 0x30fb: [0xb7],
  // small triangles -> the large ones (the Switch fonts have only those)
  0x25be: [0x25bc], 0x25b4: [0x25b2], 0x25b8: [0x25b6], 0x25c2: [0x25c0],
  0x25bf: [0x25bd], 0x25b5: [0x25b3], 0x25b9: [0x25b7], 0x25c3: [0x25c1],
  0x2039: [0x3c], 0x203a: [0x3e],
};

/**
 * Characters the Switch system font lacks as well (it drew a dot instead of "❤"): the one it has in their
 * place. Variation selectors only pick a glyph's style and are never drawn.
 */
function systemFontChar(cp: number, ch: string): string {
  if (cp === 0xfe0e || cp === 0xfe0f) return '';
  if (cp === 0x2763 || cp === 0x2764 || (cp >= 0x1f493 && cp <= 0x1f49f)) return '\u2665';
  return ch;
}

/** The Switch's other built-in fonts (shared fonts), for characters the Standard font (system-ui) lacks. */
const SYSTEM_EXTRA_FONTS: Array<{ type: number; family: string }> = [
  { type: 4, family: 'sw2-system-ko' },  // Korean
  { type: 1, family: 'sw2-system-sc' },  // Simplified Chinese
  { type: 2, family: 'sw2-system-scx' }, // Simplified Chinese, extension
  { type: 3, family: 'sw2-system-tc' },  // Traditional Chinese
];
let standardCoverage: Coverage | null | undefined; // undefined: not read yet
const extraCoverage = new Map<number, Coverage | null>();
const systemFamilyCache = new Map<number, string>();
let systemFontFace: any = null; // the native FontFace and font set, set by installGlyphFallback
let systemFontSet: any = null;
let systemFontLog: LogFn | undefined;
let missingLogged = 0;

function readSystemFont(type: number): ArrayBuffer | null {
  try {
    const native = (globalThis as any).__drNative; // the runtime deletes `$` before game code runs
    return typeof native?.getSystemFont === 'function' ? native.getSystemFont(type) : null;
  } catch {
    return null;
  }
}

function standardFontCoverage(): Coverage | null {
  if (standardCoverage === undefined) {
    const data = readSystemFont(0);
    standardCoverage = data ? readFontCoverage(data) : null;
  }
  return standardCoverage;
}

/** The family that draws `cp` when the game font lacks it: system-ui, or the first other built-in font that has it. */
export function systemFamilyFor(cp: number): string {
  const cached = systemFamilyCache.get(cp);
  if (cached) return cached;
  standardFontCoverage();
  let family = FALLBACK_FAMILY;
  if (standardCoverage && !covers(standardCoverage, cp) && systemFontFace && systemFontSet) {
    for (const x of SYSTEM_EXTRA_FONTS) {
      if (!extraCoverage.has(x.type)) {
        let cov: Coverage | null = null;
        const data = readSystemFont(x.type);
        if (data) {
          cov = readFontCoverage(data);
          try {
            if (cov) systemFontSet.add(new systemFontFace(x.family, data));
          } catch {
            cov = null;
          }
        }
        extraCoverage.set(x.type, cov);
        systemFontLog?.(`[fonts] Switch built-in font '${x.family}' ${cov ? `loaded (${Math.round(((data as ArrayBuffer).byteLength) / 1024)} KB)` : 'not available'}`);
      }
      const cov = extraCoverage.get(x.type);
      if (cov && covers(cov, cp)) {
        family = x.family;
        break;
      }
    }
    if (family === FALLBACK_FAMILY && missingLogged < 3 && !isBlank(cp)) {
      missingLogged++;
      systemFontLog?.(`[fonts] no Switch font has "${String.fromCodePoint(cp)}" (U+${cp.toString(16).toUpperCase()}): drawn as a box`);
    }
  }
  if (systemFamilyCache.size >= 4096) systemFamilyCache.clear();
  systemFamilyCache.set(cp, family);
  return family;
}

/** For tests: forget the system font coverage. */
export function resetSystemFonts(): void {
  standardCoverage = undefined;
  extraCoverage.clear();
  systemFamilyCache.clear();
}

/** Runs ready to draw: the game font (null) or a system family for each run. */
export function fontRunsFor(runs: Array<[string, boolean]>): Array<[string, string | null]> {
  const out: Array<[string, string | null]> = [];
  for (const [s, fb] of runs) {
    if (!fb) {
      out.push([s, null]);
      continue;
    }
    for (const ch of s) {
      const cp = ch.codePointAt(0)!;
      const family = isBlank(cp) && out.length && out[out.length - 1][1] ? out[out.length - 1][1]! : systemFamilyFor(cp);
      const last = out[out.length - 1];
      if (last && last[1] === family) last[0] += ch;
      else out.push([ch, family]);
    }
  }
  return out;
}

function lookalikeFor(cov: Coverage, cp: number): number {
  const list = LOOKALIKES[cp];
  if (list) for (const alt of list) if (covers(cov, alt)) return alt;
  // full-width ASCII (！ ＡＢ １２) -> ASCII
  if (cp >= 0xff01 && cp <= 0xff5e && covers(cov, cp - 0xfee0)) return cp - 0xfee0;
  return 0;
}

/** Replaces characters the font lacks by look-alikes it has (￥ -> ¥). Returns `text` itself when nothing changed. */
export function substituteLookalikes(text: string, primary: string): string {
  const cov = coverageOf(primary);
  if (!cov || !text) return text;
  // Fast zero-allocation charCodeAt scan: 99%+ of strings have all characters covered.
  const len = text.length;
  let needsSub = false;
  for (let idx = 0; idx < len; idx++) {
    const cu = text.charCodeAt(idx);
    let cp = cu;
    if (cu >= 0xd800 && cu <= 0xdbff && idx + 1 < len) {
      const lo = text.charCodeAt(idx + 1);
      if (lo >= 0xdc00 && lo <= 0xdfff) {
        cp = ((cu - 0xd800) << 10) + (lo - 0xdc00) + 0x10000;
        idx++;
      }
    }
    if (!isBlank(cp) && !covers(cov, cp) && lookalikeFor(cov, cp)) {
      needsSub = true;
      break;
    }
  }
  if (!needsSub) return text;
  const out = Array.from(text);
  for (let i = 0; i < out.length; i++) {
    const cp = out[i].codePointAt(0)!;
    if (!isBlank(cp) && !covers(cov, cp)) {
      const alt = lookalikeFor(cov, cp);
      if (alt) out[i] = String.fromCodePoint(alt);
    }
  }
  return out.join('');
}

/** Splits `text` into runs: [text, usesFallback]. Null when the font has every character (the usual case). */
export function splitByCoverage(text: string, primary: string): Array<[string, boolean]> | null {
  const cov = coverageOf(primary);
  if (!cov || !text) return null;
  // Fast zero-allocation charCodeAt scan: avoids string iterator + 1-char string allocations on hit.
  const len = text.length;
  let missing = false;
  for (let idx = 0; idx < len; idx++) {
    const cu = text.charCodeAt(idx);
    let cp = cu;
    if (cu >= 0xd800 && cu <= 0xdbff && idx + 1 < len) {
      const lo = text.charCodeAt(idx + 1);
      if (lo >= 0xdc00 && lo <= 0xdfff) {
        cp = ((cu - 0xd800) << 10) + (lo - 0xdc00) + 0x10000;
        idx++;
      }
    }
    if (!isControl(cp) && !covers(cov, cp)) { missing = true; break; }
  }
  if (!missing) return null;
  const runs: Array<[string, boolean]> = [];
  for (const raw of text) {
    const cp = raw.codePointAt(0)!;
    const fb = !isControl(cp) && !covers(cov, cp);
    const ch = fb ? systemFontChar(cp, raw) : raw;
    if (!ch) continue;
    const joinable = isControl(cp) || (isSpace(cp) && !fb);
    const last = runs[runs.length - 1];
    if (last && (last[1] === fb || joinable)) last[0] += ch;
    else runs.push([ch, fb]);
  }
  return runs;
}

/**
 * Wraps the native FontFace (to read the cmap of every font a game registers) and the canvas text methods.
 * Call once, before the game's fonts are loaded.
 */
export function installGlyphFallback(log?: LogFn): boolean {
  const g = globalThis as any;
  const NativeFontFace = g.FontFace;
  if (typeof NativeFontFace !== 'function') return false;
  let changed = false;

  // Coverage is taken when a font is added to the font set (what nx.js searches); without a set (tests), when made.
  const faceBytes = new WeakMap<object, ArrayBuffer | ArrayBufferView>();
  let addHooked = false;
  const fontSet = g.fonts ?? g.document?.fonts;
  const setProto = fontSet ? Object.getPrototypeOf(fontSet) : null;
  if (setProto && typeof setProto.add === 'function') {
    if (!setProto.__drCoverageAdd) {
      const origAdd = setProto.add;
      setProto.add = function (this: any, face: any) {
        if (face && face.__drStub) return this; // placeholder of a font still loading (see mz-compat)
        const fam = familyKey(face?.family);
        if (fam) addKnownFamily(fam);
        const bytes = face && typeof face === 'object' ? (g.__drFaceBytes as WeakMap<object, any> | undefined)?.get(face) : null;
        if (bytes) {
          try { registerFontCoverage(face.family, bytes); } catch { /* ignore */ }
        }
        return origAdd.apply(this, arguments as any);
      };
      setProto.__drCoverageAdd = true;
      changed = true;
    }
    addHooked = true;
  }
  if (!(g.__drFaceBytes instanceof WeakMap)) g.__drFaceBytes = faceBytes;
  systemFontFace = NativeFontFace; // for the Switch's other built-in fonts (systemFamilyFor)
  systemFontSet = fontSet ?? null;
  systemFontLog = log;

  if (!NativeFontFace.__drCoverage) {
    const bytesOf = g.__drFaceBytes as WeakMap<object, any>;
    const Wrapped = function (this: any, family: string, source: any, descriptors?: any) {
      const face = new NativeFontFace(family, source, descriptors);
      if (source instanceof ArrayBuffer || ArrayBuffer.isView(source)) {
        if (addHooked) bytesOf.set(face, source);
        else {
          try { registerFontCoverage(family, source); } catch { /* ignore */ }
        }
      }
      return face;
    } as any;
    for (const k of Object.getOwnPropertyNames(NativeFontFace)) {
      if (!(k in Wrapped)) {
        try { Wrapped[k] = NativeFontFace[k]; } catch { /* ignore */ }
      }
    }
    Wrapped.prototype = NativeFontFace.prototype;
    Wrapped.__drCoverage = true;
    g.FontFace = Wrapped;
    changed = true;
  }

  const loggedFamilies = new Set<string>();
  const protos = [g.CanvasRenderingContext2D?.prototype, g.OffscreenCanvasRenderingContext2D?.prototype]
    .filter((p, i, a) => p && a.indexOf(p) === i);
  for (const proto of protos) {
    if (proto.__drGlyphFallback) continue;
    const origFill = proto.fillText;
    const origStroke = proto.strokeText;
    const origMeasure = proto.measureText;
    if (typeof origFill !== 'function' || typeof origMeasure !== 'function') continue;
    proto.__drGlyphFallback = true;
    changed = true;

    // null: draw as it is; runs null: only look-alikes were swapped in (`text` has them)
    const runsFor = (ctx: any, text: any): { text: string; runs: Array<[string, boolean]> | null; parsed: ParsedFont } | null => {
      if (typeof text !== 'string' || !text || coverageByFamily.size === 0) return null;
      const parsed = parseCanvasFont(ctx.font);
      if (!parsed) return null;
      const swapped = substituteLookalikes(text, parsed.primary);
      const runs = splitByCoverage(swapped, parsed.primary);
      return runs || swapped !== text ? { text: swapped, runs, parsed } : null;
    };

    const measureRuns = (ctx: any, runs: Array<[string, string | null]>, parsed: ParsedFont) => {
      const font = ctx.font;
      const widths: number[] = [];
      let total = 0;
      for (const [s, family] of runs) {
        if (family) ctx.font = `${parsed.prefix}${family}`;
        const w = origMeasure.call(ctx, s).width;
        if (family) ctx.font = font;
        widths.push(w);
        total += w;
      }
      return { widths, total };
    };

    const drawRuns = (draw: (this: any, ...a: any[]) => any, ctx: any, text: string, x: number, y: number,
      maxWidth: number | undefined, split: { runs: Array<[string, boolean]>; parsed: ParsedFont }) => {
      if (loggedFamilies.size < 8 && !loggedFamilies.has(split.parsed.primary)) {
        loggedFamilies.add(split.parsed.primary);
        const missing = split.runs.filter((r) => r[1]).map((r) => r[0]).join('').slice(0, 12);
        log?.(`[fonts] characters missing in '${split.parsed.primary}' (e.g. "${missing}") are drawn with the Switch system font`);
      }
      const runs = fontRunsFor(split.runs);
      const { widths, total } = measureRuns(ctx, runs, split.parsed);
      const align = String(ctx.textAlign || 'start');
      let start = x;
      if (align === 'center') start = x - total / 2;
      else if (align === 'right' || align === 'end') start = x - total;
      const squeeze = maxWidth !== undefined && maxWidth > 0 && total > maxWidth ? maxWidth / total : 1;
      const font = ctx.font;
      ctx.save();
      try {
        ctx.textAlign = 'left';
        if (squeeze !== 1) {
          ctx.translate(start, 0);
          ctx.scale(squeeze, 1);
          start = 0;
        }
        let cx = start;
        for (let i = 0; i < runs.length; i++) {
          const [s, family] = runs[i];
          ctx.font = family ? `${split.parsed.prefix}${family}` : font;
          draw.call(ctx, s, cx, y);
          cx += widths[i];
        }
      } finally {
        ctx.restore();
      }
    };

    proto.fillText = function (this: any, text: any, x: number, y: number, maxWidth?: number) {
      const split = runsFor(this, text);
      const t = split ? split.text : text;
      if (split && !split.runs && loggedFamilies.size < 8 && !loggedFamilies.has(`~${split.parsed.primary}`)) {
        loggedFamilies.add(`~${split.parsed.primary}`);
        log?.(`[fonts] '${split.parsed.primary}' lacks some characters: drawn as look-alikes it has ("${text.slice(0, 12)}" -> "${t.slice(0, 12)}")`);
      }
      if (!split?.runs) return maxWidth === undefined ? origFill.call(this, t, x, y) : origFill.call(this, t, x, y, maxWidth);
      drawRuns(origFill, this, t, x, y, maxWidth, split as any);
    };
    if (typeof origStroke === 'function') {
      proto.strokeText = function (this: any, text: any, x: number, y: number, maxWidth?: number) {
        const split = runsFor(this, text);
        const t = split ? split.text : text;
        if (!split?.runs) return maxWidth === undefined ? origStroke.call(this, t, x, y) : origStroke.call(this, t, x, y, maxWidth);
        drawRuns(origStroke, this, t, x, y, maxWidth, split as any);
      };
    }
    proto.measureText = function (this: any, text: any) {
      const split = runsFor(this, text);
      if (split && !split.runs) return origMeasure.call(this, split.text);
      const base = origMeasure.call(this, text);
      if (!split?.runs) return base;
      const { total } = measureRuns(this, fontRunsFor(split.runs), split.parsed);
      const out: any = {};
      for (const k of ['actualBoundingBoxLeft', 'actualBoundingBoxRight', 'actualBoundingBoxAscent',
        'actualBoundingBoxDescent', 'fontBoundingBoxAscent', 'fontBoundingBoxDescent', 'alphabeticBaseline',
        'hangingBaseline', 'ideographicBaseline', 'emHeightAscent', 'emHeightDescent']) {
        if (base && base[k] !== undefined) out[k] = base[k];
      }
      out.width = total;
      return out;
    };
  }
  return changed;
}
