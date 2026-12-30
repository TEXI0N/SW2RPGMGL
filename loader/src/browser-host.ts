/**
 * Browser / DOM host shim for running RPG Maker MV (+ PIXI.js v4)
 * on nx.js for Nintendo Switch 2 (Skia Ganesh GL over OunceVK + FFmpeg Video).
 */
import type { AssetReader } from './assets';
import { installGlyphFallback } from './glyph-fallback';
import { decodeUtf8Safe, encodeUtf8Safe } from './node-compat';
import type { PreparedScriptCache } from './script-cache';
import { RepeatedPattern } from './repeated-pattern';
import { log } from './log';

export type DisplayMode = 'fit' | 'stretch' | 'pixel';
/**
 * nx.js's native video player, kept at engine start: RPG Maker MZ defines its own global `Video` (a static
 * class that throws when constructed), which replaces it once the game's scripts run.
 */
const NATIVE_VIDEO: any = (globalThis as any).Video;

export type FilterMode = 'auto' | 'nearest' | 'bilinear' | 'trilinear' | 'bicubic';
/** Quick Menu names, the same in every engine ("Scaling Filter: ..."). */
export const FILTER_LABELS: Record<FilterMode, string> = {
  auto: 'Auto',
  nearest: 'Crisp (Nearest)',
  bilinear: 'Smooth (Bilinear)',
  trilinear: 'Trilinear',
  bicubic: 'Bicubic',
};
/** WebGL games (MZ) can only use these. */
export const MZ_FILTER_MODES: FilterMode[] = ['auto', 'nearest', 'bilinear'];

export interface ViewportRect {
  x: number;
  y: number;
  w: number;
  h: number;
  gw: number;
  gh: number;
}

/**
 * Prepares a game script before it runs; null skips it. `nativeGlobal`: the script runs as a real classic script
 * (runGlobalScript), so the rewrites that only emulate <script> scoping under eval are not needed.
 */
export type ScriptFilter = (path: string, source: string, opts?: { nativeGlobal?: boolean }) => string | null;

let nativeScriptsOff = false;

/** "nativeScripts": false in sw2rpgmgl.json: the old eval loading, to compare a game both ways. */
export function setNativeScripts(on: boolean, log?: (m: string) => void): void {
  nativeScriptsOff = !on;
  const available = typeof (globalThis as any).__drNative?.runGlobalScript === 'function';
  log?.(`[scripts] ${on && available ? 'native classic scripts' : `eval with rewrites${on ? ' (runtime has no native runner)' : ' ("nativeScripts": false)'}`}`);
}

/** The runtime's classic-script runner (nxjs-switch2/source/pixels-switch.cc), or null on older runtimes. */
function nativeScriptRunner(): ((source: string, url: string) => unknown) | null {
  if (nativeScriptsOff) return null;
  const fn = (globalThis as any).__drNative?.runGlobalScript;
  return typeof fn === 'function' ? fn : null;
}

const TOP_LEVEL_CLASS_RE = /^class\s+([A-Za-z_$][\w$]*)/gm;

/**
 * Runs a game script in the global scope like a browser <script> tag: natively when the runtime can (top-level
 * let / const / class shared with later scripts), else through an indirect eval (the preparer then rewrites
 * those). Top-level classes also go on globalThis, as the eval rewrite did, for code that looks them up there.
 */
export function runGameScript(code: string, url: string): void {
  if (code.includes('import.meta.url')) {
    if (!(globalThis as any).__drImportMetaUrl) {
      (globalThis as any).__drImportMetaUrl = 'file:///index.html';
    }
    code = code.replace(/\bimport\.meta\.url\b/g, 'globalThis.__drImportMetaUrl');
  }
  const run = nativeScriptRunner();
  if (!run) {
    (0, eval)(`${code}\n//# sourceURL=${url}`);
    return;
  }
  run(code, url);
  TOP_LEVEL_CLASS_RE.lastIndex = 0;
  const names = new Set<string>();
  for (let m = TOP_LEVEL_CLASS_RE.exec(code); m; m = TOP_LEVEL_CLASS_RE.exec(code)) names.add(m[1]);
  if (!names.size) return;
  const exports = Array.from(names, (n) =>
    `if (typeof ${n} === 'function' && !Object.prototype.hasOwnProperty.call(globalThis, '${n}')) globalThis.${n} = ${n};`);
  try { run(exports.join('\n'), 'sw2rpgmgl:class-exports'); } catch { /* a name was not a global class */ }
}

export interface BrowserHost {
  loadScript(path: string): Promise<void>;
  settled(): Promise<void>;
  beginFrame(): void;
  endFrame(activeVideo?: any | null): void;
  present(activeVideo?: any | null): void;
  isDirectGpu(): boolean;
  markLetterboxDirty(): void;
  setDisplayMode(mode: DisplayMode): void;
  getDisplayMode(): DisplayMode;
  setFilterMode(mode: FilterMode): void;
  getFilterMode(): FilterMode;
  getViewport(): ViewportRect;
  getScreenContext(): any;
  getWebGLContext(): any;
  ensureWebGLContext(): any;
  getGameCanvas(): any;
  forceStopVideos(): void;
  getSkippedScripts?(): string[];
}

/** Rewrites GLSL `lowp`/`mediump` qualifiers (incl. `precision ... float;`) to `highp`. */
export function promoteShaderPrecision(source: string): string {
  return source.replace(/\b(?:lowp|mediump)\b/g, 'highp');
}

export function computeViewport(
  gw: number,
  gh: number,
  sw: number,
  sh: number,
  mode: DisplayMode,
): ViewportRect {
  if (gw <= 0 || gh <= 0 || sw <= 0 || sh <= 0) {
    return { x: 0, y: 0, w: sw, h: sh, gw, gh };
  }
  if (mode === 'stretch') {
    return { x: 0, y: 0, w: sw, h: sh, gw, gh };
  }
  if (mode === 'pixel') {
    const scale = Math.max(1, Math.floor(Math.min(sw / gw, sh / gh)));
    const w = Math.min(sw, gw * scale);
    const h = Math.min(sh, gh * scale);
    return { x: Math.floor((sw - w) / 2), y: Math.floor((sh - h) / 2), w, h, gw, gh };
  }
  // 'fit': preserve 816:624 aspect ratio centered with black letterboxing
  const scale = Math.min(sw / gw, sh / gh);
  const w = Math.round(gw * scale);
  const h = Math.round(gh * scale);
  return { x: Math.floor((sw - w) / 2), y: Math.floor((sh - h) / 2), w, h, gw, gh };
}

export interface BrowserHostOptions {
  gameTitle?: string;
  displayMode?: DisplayMode;
  filterMode?: FilterMode;
  enableWebGL?: boolean;
  /** prepared game scripts from earlier starts (script-cache.ts) */
  scriptCache?: PreparedScriptCache | null;
}

/**
 * Font families that exist on the Switch only because the loader registered every file in `www/fonts/`
 * under its file name, but which the game never declares (gamefont.css, FontLoad, Graphics.loadFont,
 * FontFace, an injected @font-face rule). On PC such a family does not exist, so the browser draws the
 * text with its default font; games are laid out for that (e.g. Demons Roots EN: GraphicalDesignMode
 * windows ask for 'hoso' = hoso.ttf, a monospaced M+ font, and the English descriptions only fit in a
 * proportional font). Lower-case names; filled by the MV font setup.
 */
function undeclaredFontFamilies(): Set<string> | null {
  const set = (globalThis as any).__drUndeclaredFontFamilies;
  return set instanceof Set && set.size > 0 ? set : null;
}

/** The game declared this family itself, so it must resolve to the game's font like on PC. */
export function declareFontFamily(family: unknown): void {
  const set = undeclaredFontFamilies();
  if (!set) return;
  const name = String(family ?? '').replace(/["']/g, '').trim().toLowerCase();
  if (name && set.delete(name)) {
    (globalThis as any).__drFontLog?.(`[fonts] '${name}' declared by the game -> using its font file`);
  }
}

/** Families declared by `@font-face` rules in CSS text a game injects at runtime. */
export function declareCssFontFaces(css: unknown): void {
  const text = String(css ?? '');
  if (!/@font-face/i.test(text)) return;
  const blockRe = /@font-face\s*\{([^}]*)\}/gi;
  let block: RegExpExecArray | null;
  while ((block = blockRe.exec(text)) !== null) {
    const famMatch = /font-family\s*:\s*(?:"([^"]+)"|'([^']+)'|([^;,\n}]+))/i.exec(block[1]);
    const family = (famMatch?.[1] ?? famMatch?.[2] ?? famMatch?.[3] ?? '').trim();
    if (!family) continue;
    declareFontFamily(family);
    const urlMatch = /url\s*\(\s*(?:"([^"]+)"|'([^']+)'|([^)]+))\s*\)/i.exec(block[1]);
    const url = (urlMatch?.[1] ?? urlMatch?.[2] ?? urlMatch?.[3] ?? '').trim();
    if (url) {
      try { (globalThis as any).__drRegisterFontFamily?.(family, url); } catch { /* ignore */ }
    }
  }
}

/**
 * Drop undeclared families from a CSS font string ("28px hoso" -> "28px sans-serif"), so the text uses
 * the default font as it does on PC.
 */
/**
 * Plugins that turn alert/confirm/prompt into HTML pop-ups (rpg_custom_Dialog_MZ) stop the scene until the
 * pop-up is closed. The engine cannot show HTML, so the game froze for good (with the Quick Menu, which runs
 * in the same loop). Their messages go to the log instead and the answer comes at once: OK / the default.
 * The plugin's versions answer with Promises, so these do too. Returns the names replaced.
 */
export function replaceHtmlDialogs(g: Record<string, any>, logFn: (m: string) => void = log): string[] {
  const replaced: string[] = [];
  for (const kind of ['alert', 'confirm', 'prompt']) {
    const f = g[kind];
    if (typeof f !== 'function' || f.__drEngine) continue;
    const src = Function.prototype.toString.call(f);
    if (/\[native code\]/.test(src) || !/createElement|createDialog|enqueue|innerHTML|appendChild/.test(src)) continue;
    const answer = (msg: any, def?: any) => {
      logFn(`[${kind}] ${String(msg ?? '').replace(/\s+/g, ' ').slice(0, 300)}`);
      return Promise.resolve(kind === 'confirm' ? true : kind === 'prompt' ? (def ?? '') : undefined);
    };
    (answer as any).__drEngine = true;
    g[kind] = answer;
    replaced.push(kind);
  }
  return replaced;
}

export function stripUndeclaredFontFamilies(font: string): string {
  const set = undeclaredFontFamilies();
  if (!set) return font;
  const m = /^(.*?\d*\.?\d+(?:px|pt|em|rem|%)(?:\s*\/\s*\S+)?\s+)(.+)$/i.exec(font);
  if (!m) return font;
  const fams = m[2].split(',');
  const kept = fams.filter((f) => !set.has(f.replace(/["']/g, '').trim().toLowerCase()));
  if (kept.length === fams.length) return font;
  return m[1] + (kept.length ? kept.join(',').trim() : 'sans-serif');
}

/**
 * Patch native CanvasRenderingContext2D / OffscreenCanvasRenderingContext2D `font` property:
 * 1. Strips CSS weight/style tokens ('bold', 'italic', 'oblique') before calling nx.js's native setter,
 *    preventing `addSystemFont()` (`$.getSystemFont(0)`) from leaking ~6 MiB of PlSharedFontType_Standard
 *    buffers per bold/italic call.
 * 2. Preserves the exact logical CSS `font` string on `this.__drCssFont` so custom JS font renderers
 *    like `OpenTypePixelFont.js` (`getFont(this.font)`) always see the exact family, size, and italic
 *    flags (even for virtual font families such as `rmmz-tinyfont` or `Tiny Pixel`).
 */
const FONT_SIZE_PREFIX_RE = /^(.*?\d*\.?\d+(?:px|pt|em|rem|%)(?:\s*\/\s*\S+)?\s+)(.+)$/i;
const GENERIC_FONT_FAMILIES = new Set(['serif', 'sans-serif', 'monospace', 'cursive', 'fantasy', 'system-ui']);

/**
 * Font families nx.js cannot use ("invalid font face": a broken or too large font file), by lower-case name
 * without quotes. They are dropped from later font strings, so the next family in the CSS list is used
 * (it used to be the system font, and the failed load was retried and logged for every size).
 */
const badFontFamilies = new Set<string>();

function fontFamilyKey(f: string): string {
  return f.replace(/["']/g, '').trim().toLowerCase();
}

/** `font` without the families known to be unusable (the system font when none is left). */
export function dropBadFontFamilies(font: string): string {
  if (!badFontFamilies.size) return font;
  const m = FONT_SIZE_PREFIX_RE.exec(font);
  if (!m) return font;
  const fams = m[2].split(',');
  const kept = fams.filter((f) => !badFontFamilies.has(fontFamilyKey(f)));
  if (kept.length === fams.length) return font;
  return m[1] + (kept.length ? kept.join(',').trim() : 'sans-serif');
}

/** For tests: forget the unusable families. */
export function resetBadFontFamilies(): void {
  badFontFamilies.clear();
}

export function installFontLeakGuard(ctx: any): void {
  if (!ctx) return;
  try {
    const ctxProto = Object.getPrototypeOf(ctx);
    const fontDesc = ctxProto ? Object.getOwnPropertyDescriptor(ctxProto, 'font') : null;
    if (fontDesc?.set && !(ctxProto as any).__drFontPatched) {
      (ctxProto as any).__drFontPatched = true;
      const origSetFont = fontDesc.set;
      const origGetFont = fontDesc.get;
      let inNativeSetFont = false;
      Object.defineProperty(ctxProto, 'font', {
        configurable: true,
        enumerable: true,
        get() {
          // IMPORTANT: nx.js's native `set font(v)` starts with `if (!v || this.font === v) return;`!
          // While inside `origSetFont`, we MUST return the real C++ Skia font (`origGetFont`), never
          // `__drCssFont`, otherwise `this.font === v` short-circuits and Skia never loads the font!
          if (inNativeSetFont) {
            return origGetFont ? origGetFont.call(this) : '';
          }
          return (this as any).__drCssFont || (origGetFont ? origGetFont.call(this) : '16px sans-serif');
        },
        set(v: string) {
          const raw = String(v ?? '').trim();
          if (!raw) return;
          // nx.js's setter re-parses the CSS font string and searches the font list in JS on every
          // assignment, and RPG Maker sets the same font for every drawText/measureText call (once per
          // character in message/help windows). Skip it when this exact string was the last one set AND
          // the native font is still the one that set produced (context.restore() may have changed it).
          const self = this as any;
          if (self.__drLastFontRaw === raw && origGetFont && origGetFont.call(this) === self.__drLastFontNative) {
            self.__drCssFont = raw;
            return;
          }
          const clean = dropBadFontFamilies(stripUndeclaredFontFamilies(raw.replace(
            /\b(?:italic|oblique|bold|bolder|lighter|small-caps|[1-9]00)\s+/gi,
            '',
          )));
          inNativeSetFont = true;
          try {
            origSetFont.call(this, clean);
            // nx.js's native `set font` silently returns without changing the font size when none of the
            // listed families is registered and neither 'sans-serif' nor 'system-ui' is in the list
            // (e.g. `22px messageFont` or `24px Arial`), leaving newly created canvases stuck at 10px.
            // Match browser CSS behavior: fall back to `sans-serif` at the requested size.
            if (origGetFont && origGetFont.call(this) !== clean) {
              const m = FONT_SIZE_PREFIX_RE.exec(clean);
              if (m) {
                try { origSetFont.call(this, `${m[1]}sans-serif`); } catch { /* keep previous font */ }
              }
            }
          } catch (err) {
            // nx.js throws "invalid font face" when a registered font file cannot be used (a 20+ MB font in
            // A Simple Life): try the list's families one by one, remember the ones that fail, and use the
            // system font only when none works.
            const m = FONT_SIZE_PREFIX_RE.exec(clean);
            const prefix = m ? m[1] : '16px ';
            let ok = false;
            for (const fam of m ? m[2].split(',').map((f) => f.trim()).filter(Boolean) : []) {
              const key = fontFamilyKey(fam);
              if (GENERIC_FONT_FAMILIES.has(key)) break; // the system font, below
              try {
                origSetFont.call(this, prefix + fam);
                ok = true;
                break;
              } catch (famErr) {
                if (!badFontFamilies.has(key)) {
                  badFontFamilies.add(key);
                  log(`[fonts] font '${fam.replace(/["']/g, '')}' cannot be used ` +
                    `(${String((famErr as any)?.message ?? famErr ?? err)}): the next font of the list instead`);
                }
              }
            }
            if (!ok) {
              try { origSetFont.call(this, `${prefix}sans-serif`); } catch { /* keep the previous font */ }
            }
          } finally {
            inNativeSetFont = false;
          }
          (this as any).__drCssFont = raw;
          self.__drLastFontRaw = raw;
          self.__drLastFontNative = origGetFont ? origGetFont.call(this) : undefined;
        },
      });
      // restore() puts the native font back, so the font name read back must follow it: a stale name made
      // the next drawText see the wrong font (the glyph fallback drew the outline in the Korean font, then the
      // body with the game font, which has no Korean: dots in the letters).
      const origSave = ctxProto.save;
      const origRestore = ctxProto.restore;
      if (typeof origSave === 'function' && typeof origRestore === 'function') {
        ctxProto.save = function (this: any) {
          (this.__drFontStack ??= []).push(this.__drCssFont);
          return origSave.apply(this, arguments as any);
        };
        ctxProto.restore = function (this: any) {
          const stack = this.__drFontStack;
          if (stack && stack.length) this.__drCssFont = stack.pop();
          return origRestore.apply(this, arguments as any);
        };
      }
    }
  } catch { /* ignore */ }
}

/**
 * Mirror plugin-added or overridden text/drawing methods (such as `OpenTypePixelFont.js`'s
 * `_groupTextForDrawing`, `_measureText`, `measureText`, `_pathText`, `_fillText`, `fillText`,
 * `_strokeText`, `strokeText`) from `CanvasRenderingContext2D.prototype` onto
 * `OffscreenCanvasRenderingContext2D.prototype` so `OffscreenCanvas`-backed RPG Maker Bitmaps
 * render pixel/custom fonts identically to HTMLCanvasElement!
 */
export function syncCanvas2DPluginPrototypes(runtime: Record<string, any> = globalThis as any): any[] {
  const protos: any[] = [];
  const c2dProto = runtime?.CanvasRenderingContext2D?.prototype;
  if (c2dProto) protos.push(c2dProto);

  let offProto = runtime?.OffscreenCanvasRenderingContext2D?.prototype ?? null;
  if (!offProto && typeof runtime?.OffscreenCanvas === 'function') {
    try {
      const probe = new runtime.OffscreenCanvas(1, 1).getContext('2d');
      if (probe) {
        installFontLeakGuard(probe);
        offProto = Object.getPrototypeOf(probe);
      }
    } catch { /* ignore */ }
  }
  if (offProto && offProto !== c2dProto) {
    protos.push(offProto);
    if (c2dProto) {
      const syncKeys = [
        '_groupTextForDrawing',
        '_measureText',
        'measureText',
        '_pathText',
        '_fillText',
        'fillText',
        '_strokeText',
        'strokeText',
      ];
      for (const key of syncKeys) {
        if (typeof c2dProto[key] === 'function' && offProto[key] !== c2dProto[key]) {
          // Only overwrite built-in methods (measureText/fillText/strokeText) when a plugin actually
          // installed custom OpenType/canvas text hooks or explicitly replaced them.
          const isCustomHook = key.startsWith('_') || typeof c2dProto._groupTextForDrawing === 'function';
          if (isCustomHook) {
            const origOff = typeof offProto[key] === 'function' ? offProto[key] : null;
            const c2dFn = c2dProto[key];
            try {
              offProto[key] = origOff && !key.startsWith('_')
                ? function (this: any) {
                    try {
                      return c2dFn.apply(this, arguments as any);
                    } catch {
                      return origOff.apply(this, arguments as any);
                    }
                  }
                : c2dFn;
            } catch { /* ignore */ }
          }
        }
      }
      // Helpers a plugin adds to CanvasRenderingContext2D only (OcRam_Lights: ctx.radialGradient(...)) are
      // missing on the OffscreenCanvas contexts the bitmaps draw with: "ctx.radialGradient is not a function".
      for (const key of Object.getOwnPropertyNames(c2dProto)) {
        if (key.startsWith('__') || key in offProto) continue;
        const d = Object.getOwnPropertyDescriptor(c2dProto, key);
        if (!d || typeof d.value !== 'function') continue;
        try { offProto[key] = d.value; } catch { /* ignore */ }
      }
    }
  }
  return protos;
}

export function createBrowserHost(
  assets: AssetReader,
  filter: ScriptFilter,
  screenSurface: any,
  options?: BrowserHostOptions,
): BrowserHost {
  const enableWebGL = Boolean(options?.enableWebGL);
  const scriptCache = options?.scriptCache ?? null;
  // before any game font is registered: per-character fallback to the Switch system font
  installGlyphFallback(log);
  const screenCtx = enableWebGL ? null : screenSurface.getContext('2d');
  if (screenCtx) {
    installFontLeakGuard(screenCtx);
  } else {
    try {
      const probe = new OffscreenCanvas(1, 1).getContext('2d');
      installFontLeakGuard(probe);
    } catch { /* ignore */ }
  }
  let webglCtx: any = null;
  let webglDrawFbo: any = null;
  let webglRawViewport = false;
  // While set, the screen viewport covers the whole screen instead of the game's letterboxed area: the Quick Menu
  // is drawn into a screen-sized canvas and shown pixel for pixel, so its text stays sharp in low-res games.
  let webglFullScreenOverlay = false;
  let displayMode: DisplayMode = options?.displayMode ?? 'fit';
  let filterMode: FilterMode = options?.filterMode ?? 'auto';
  /** WebGL (MZ): re-applies the scaling filter to the game's textures (set up with the WebGL context). */
  let webglFilterRefresh: (() => void) | null = null;
  let gameCanvas: CanvasNode | undefined;
  let lastViewport: ViewportRect = computeViewport(816, 624, screenSurface.width, screenSurface.height, displayMode);

  function getOrCreateWebGL2(): any {
    if (!enableWebGL || !screenSurface) return null;
    if (webglCtx) return webglCtx;
    const gl = screenSurface.getContext?.('webgl2');
    if (!gl) {
      log('[webgl] screen.getContext("webgl2") returned null!');
      return null;
    }
    webglCtx = gl;
    if (!gl.__drMzPatched) {
      gl.__drMzPatched = true;
      const origBindFb = gl.bindFramebuffer.bind(gl);
      const origViewport = gl.viewport.bind(gl);
      const origScissor = gl.scissor.bind(gl);
      const origEnable = typeof gl.enable === 'function' ? gl.enable.bind(gl) : null;
      const origDisable = typeof gl.disable === 'function' ? gl.disable.bind(gl) : null;
      const origTexImage2D = gl.texImage2D.bind(gl);
      const origTexSubImage2D = gl.texSubImage2D.bind(gl);
      const nativeTexImage2DSource = typeof gl.texImage2DSource === 'function'
        ? gl.texImage2DSource.bind(gl)
        : null;
      const nativeTexSubImage2DSource = typeof gl.texSubImage2DSource === 'function'
        ? gl.texSubImage2DSource.bind(gl)
        : null;
      const origUseProgram = typeof gl.useProgram === 'function' ? gl.useProgram.bind(gl) : null;
      const origBindBuffer = typeof gl.bindBuffer === 'function' ? gl.bindBuffer.bind(gl) : null;
      const origBufferData = typeof gl.bufferData === 'function' ? gl.bufferData.bind(gl) : null;
      const origBufferSubData = typeof gl.bufferSubData === 'function' ? gl.bufferSubData.bind(gl) : null;
      const origActiveTexture = typeof gl.activeTexture === 'function' ? gl.activeTexture.bind(gl) : null;
      const origBindTexture = typeof gl.bindTexture === 'function' ? gl.bindTexture.bind(gl) : null;
      const origBindRenderbuffer = typeof gl.bindRenderbuffer === 'function' ? gl.bindRenderbuffer.bind(gl) : null;
      const origBindVao = typeof gl.bindVertexArray === 'function' ? gl.bindVertexArray.bind(gl) : null;
      const origGetParameter = typeof gl.getParameter === 'function' ? gl.getParameter.bind(gl) : null;
      const origIsEnabled = typeof gl.isEnabled === 'function' ? gl.isEnabled.bind(gl) : null;
      const origBlendFunc = typeof gl.blendFunc === 'function' ? gl.blendFunc.bind(gl) : null;
      const origBlendFuncSep = typeof gl.blendFuncSeparate === 'function' ? gl.blendFuncSeparate.bind(gl) : null;
      const origBlendEq = typeof gl.blendEquation === 'function' ? gl.blendEquation.bind(gl) : null;
      const origBlendEqSep = typeof gl.blendEquationSeparate === 'function' ? gl.blendEquationSeparate.bind(gl) : null;
      const origColorMask = typeof gl.colorMask === 'function' ? gl.colorMask.bind(gl) : null;
      const origDepthMask = typeof gl.depthMask === 'function' ? gl.depthMask.bind(gl) : null;
      const origFrontFace = typeof gl.frontFace === 'function' ? gl.frontFace.bind(gl) : null;
      const origCullFace = typeof gl.cullFace === 'function' ? gl.cullFace.bind(gl) : null;
      const origPixelStorei = typeof gl.pixelStorei === 'function' ? gl.pixelStorei.bind(gl) : null;
      const SCISSOR_TEST = gl.SCISSOR_TEST ?? 0x0c11;
      const BLEND = gl.BLEND ?? 0x0be2;
      const CULL_FACE = gl.CULL_FACE ?? 0x0b44;
      const DEPTH_TEST = gl.DEPTH_TEST ?? 0x0b71;
      const STENCIL_TEST = gl.STENCIL_TEST ?? 0x0b90;
      const TEXTURE0 = gl.TEXTURE0 ?? 0x84c0;
      let lastScissor: [number, number, number, number] | null = null;
      let lastGlViewport: [number, number, number, number] | null = null;
      let scissorEnabled = false;

      // Shadow live WebGL state in JS so Live2D Cubism SaveProfile/RestoreProfile, PIXI state sync,
      // and Spine/Filter passes perform zero C++/Mesa/Zink roundtrips and preserve logical game viewport.
      let boundProgram: any = null;
      let boundArrayBuf: any = null;
      let boundElemBuf: any = null;
      let boundRenderbuffer: any = null;
      let boundVao: any = null;
      let activeTexSlot = 0;
      const boundTex2D: any[] = new Array(32).fill(null);
      const boundTexCube: any[] = new Array(32).fill(null);
      const capState = new Map<number, boolean>([
        [SCISSOR_TEST, false],
        [BLEND, false],
        [CULL_FACE, false],
        [DEPTH_TEST, false],
        [STENCIL_TEST, false],
      ]);
      let blendSrcRgb = gl.ONE ?? 1;
      let blendDstRgb = gl.ZERO ?? 0;
      let blendSrcAlpha = gl.ONE ?? 1;
      let blendDstAlpha = gl.ZERO ?? 0;
      let blendEqRgb = gl.FUNC_ADD ?? 0x8006;
      let blendEqAlpha = gl.FUNC_ADD ?? 0x8006;
      let colorMaskState: [boolean, boolean, boolean, boolean] = [true, true, true, true];
      let depthMaskState = true;
      let frontFaceState = gl.CCW ?? 0x0901;
      let cullFaceState = gl.BACK ?? 0x0405;
      let unpackFlipY = false;
      let unpackPremultiply = false;
      let unpackAlignment = 4;
      let glFrameId = 1;

      if (origUseProgram) {
        gl.useProgram = function (prog: any) {
          const next = prog || null;
          if (boundProgram === next) return;
          boundProgram = next;
          return origUseProgram(prog);
        };
      }
      if (origBindBuffer) {
        const ARRAY_BUFFER = gl.ARRAY_BUFFER ?? 0x8892;
        const ELEMENT_ARRAY_BUFFER = gl.ELEMENT_ARRAY_BUFFER ?? 0x8893;
        gl.bindBuffer = function (target: number, buf: any) {
          const next = buf || null;
          if (target === ARRAY_BUFFER) boundArrayBuf = next;
          else if (target === ELEMENT_ARRAY_BUFFER) boundElemBuf = next;
          return origBindBuffer(target, buf);
        };
        if (origBufferData) {
          gl.bufferData = function (target: number, src: any, usage: number, srcOffset?: number, length?: number) {
            if (arguments.length === 3) {
              const curBuf = target === ARRAY_BUFFER ? boundArrayBuf : (target === ELEMENT_ARRAY_BUFFER ? boundElemBuf : null);
              if (curBuf && src && ArrayBuffer.isView(src)) {
                if (curBuf.__drImmutableBuf) return;
                if (curBuf.__drSubDataSize === src.byteLength && origBufferSubData) {
                  if (curBuf.__drUploadedFrame === glFrameId) return;
                  curBuf.__drUploadedFrame = glFrameId;
                  return origBufferSubData(target, 0, src);
                }
                if (curBuf.__drSubDataSize !== undefined) {
                  curBuf.__drSubDataSize = src.byteLength;
                  curBuf.__drUploadedFrame = glFrameId;
                }
              }
              return origBufferData(target, src, usage);
            }
            return origBufferData(target, src, usage, srcOffset, length);
          };
        }
      }
      if (typeof gl.shaderSource === 'function') {
        // Shaders ask for mediump; desktop GPUs run that at full 32-bit precision, but this GPU honours it
        // as 16-bit. MZ's tilemap shader works in atlas pixel coordinates up to 2048 and clamps to the tile
        // rect: at 16 bits values above 1024 are only accurate to 1 px, so tiles sample their neighbour's
        // edge -> thin dark horizontal/vertical seams. Force highp everywhere (same output as on PC).
        const origShaderSource = gl.shaderSource.bind(gl);
        gl.shaderSource = function (shader: any, source: string) {
          return origShaderSource(shader, typeof source === 'string' ? promoteShaderPrecision(source) : source);
        };
      }
      if (origBufferSubData) {
        // PIXI v5 (MZ) uploads empty Float32Arrays for empty geometry; that's a no-op but raises
        // GL_INVALID_VALUE (0x501) on this driver and hides real errors in the perf log.
        gl.bufferSubData = function (target: number, offset: number, src: any, srcOffset?: number, length?: number) {
          if (src && ArrayBuffer.isView(src) && src.byteLength === 0) return;
          if (arguments.length === 3) return origBufferSubData(target, offset, src);
          return origBufferSubData(target, offset, src, srcOffset, length);
        };
      }
      if (origActiveTexture) {
        gl.activeTexture = function (unit: number) {
          const idx = (unit | 0) - TEXTURE0;
          if (idx >= 0 && idx < boundTex2D.length) {
            if (activeTexSlot === idx) return;
            activeTexSlot = idx;
          }
          return origActiveTexture(unit);
        };
      }
      if (origBindTexture) {
        const TEXTURE_2D = gl.TEXTURE_2D ?? 0x0de1;
        const TEXTURE_CUBE_MAP = gl.TEXTURE_CUBE_MAP ?? 0x8513;
        gl.bindTexture = function (target: number, tex: any) {
          const next = tex || null;
          if (target === TEXTURE_2D) boundTex2D[activeTexSlot] = next;
          else if (target === TEXTURE_CUBE_MAP) boundTexCube[activeTexSlot] = next;
          return origBindTexture(target, tex);
        };
      }
      // Scaling filter for WebGL games: the game's own texture filters are kept for "auto"; nearest /
      // bilinear replace them on every texture (also on the ones already made when the setting changes).
      const origTexParameteri = typeof gl.texParameteri === 'function' ? gl.texParameteri.bind(gl) : null;
      const origDeleteTexture = typeof gl.deleteTexture === 'function' ? gl.deleteTexture.bind(gl) : null;
      if (origTexParameteri && origBindTexture) {
        const TEXTURE_2D = gl.TEXTURE_2D ?? 0x0de1;
        const MAG = gl.TEXTURE_MAG_FILTER ?? 0x2800;
        const MIN = gl.TEXTURE_MIN_FILTER ?? 0x2801;
        const NEAREST = gl.NEAREST ?? 0x2600;
        const LINEAR = gl.LINEAR ?? 0x2601;
        const hasWeakRef = typeof WeakRef === 'function';
        const gameFilters = new WeakMap<object, [number, number]>(); // texture -> the game's [min, mag]
        const liveTexRefs = new Set<any>(); // WeakRef<WebGLTexture> (or raw tex fallback if WeakRef absent)
        const refByTex = new WeakMap<object, any>();
        let texTrackOps = 0;
        const pruneDeadTexRefs = () => {
          if (!hasWeakRef) return;
          for (const ref of liveTexRefs) {
            if (!ref.deref()) liveTexRefs.delete(ref);
          }
        };
        const forced = (value: number) => {
          if (filterMode === 'nearest') return NEAREST;
          if (filterMode === 'bilinear' || filterMode === 'trilinear' || filterMode === 'bicubic') return LINEAR;
          return value;
        };
        gl.texParameteri = function (target: number, pname: number, value: number) {
          if (target === TEXTURE_2D && (pname === MAG || pname === MIN)) {
            const tex = boundTex2D[activeTexSlot];
            if (tex && typeof tex === 'object') {
              const cur = gameFilters.get(tex) ?? [LINEAR, LINEAR];
              if (pname === MIN) cur[0] = value; else cur[1] = value;
              gameFilters.set(tex, cur);
              if (!refByTex.has(tex)) {
                const ref = hasWeakRef ? new WeakRef(tex) : tex;
                refByTex.set(tex, ref);
                liveTexRefs.add(ref);
                if ((++texTrackOps & 255) === 0) pruneDeadTexRefs();
              }
            }
            return origTexParameteri(target, pname, forced(value));
          }
          return origTexParameteri(target, pname, value);
        };
        if (origDeleteTexture) {
          gl.deleteTexture = function (tex: any) {
            if (tex && typeof tex === 'object') {
              gameFilters.delete(tex);
              const ref = refByTex.get(tex);
              if (ref !== undefined) {
                liveTexRefs.delete(ref);
                refByTex.delete(tex);
              }
            }
            return origDeleteTexture(tex);
          };
        }
        webglFilterRefresh = () => {
          const keep = boundTex2D[activeTexSlot] ?? null;
          for (const entry of liveTexRefs) {
            const tex = hasWeakRef ? entry.deref() : entry;
            if (!tex) {
              liveTexRefs.delete(entry);
              continue;
            }
            const pair = gameFilters.get(tex);
            if (!pair) continue;
            origBindTexture(TEXTURE_2D, tex);
            origTexParameteri(TEXTURE_2D, MIN, forced(pair[0]));
            origTexParameteri(TEXTURE_2D, MAG, forced(pair[1]));
          }
          origBindTexture(TEXTURE_2D, keep);
        };
      }
      if (origBindRenderbuffer) {
        gl.bindRenderbuffer = function (target: number, rb: any) {
          boundRenderbuffer = rb || null;
          return origBindRenderbuffer(target, rb);
        };
      }
      if (origBindVao) {
        gl.bindVertexArray = function (vao: any) {
          boundVao = vao || null;
          return origBindVao(vao);
        };
      }
      if (origBlendFunc) {
        gl.blendFunc = function (sfactor: number, dfactor: number) {
          const s = sfactor | 0;
          const d = dfactor | 0;
          if (blendSrcRgb === s && blendDstRgb === d && blendSrcAlpha === s && blendDstAlpha === d) return;
          blendSrcRgb = blendSrcAlpha = s;
          blendDstRgb = blendDstAlpha = d;
          return origBlendFunc(s, d);
        };
      }
      if (origBlendFuncSep) {
        gl.blendFuncSeparate = function (srcRGB: number, dstRGB: number, srcAlpha: number, dstAlpha: number) {
          const sr = srcRGB | 0, dr = dstRGB | 0, sa = srcAlpha | 0, da = dstAlpha | 0;
          if (blendSrcRgb === sr && blendDstRgb === dr && blendSrcAlpha === sa && blendDstAlpha === da) return;
          blendSrcRgb = sr; blendDstRgb = dr; blendSrcAlpha = sa; blendDstAlpha = da;
          return origBlendFuncSep(sr, dr, sa, da);
        };
      }
      if (origBlendEq) {
        gl.blendEquation = function (mode: number) {
          const m = mode | 0;
          if (blendEqRgb === m && blendEqAlpha === m) return;
          blendEqRgb = blendEqAlpha = m;
          return origBlendEq(m);
        };
      }
      if (origBlendEqSep) {
        gl.blendEquationSeparate = function (modeRGB: number, modeAlpha: number) {
          const mr = modeRGB | 0, ma = modeAlpha | 0;
          if (blendEqRgb === mr && blendEqAlpha === ma) return;
          blendEqRgb = mr; blendEqAlpha = ma;
          return origBlendEqSep(mr, ma);
        };
      }
      if (origColorMask) {
        gl.colorMask = function (r: boolean, g: boolean, b: boolean, a: boolean) {
          const br = Boolean(r), bg = Boolean(g), bb = Boolean(b), ba = Boolean(a);
          if (
            colorMaskState[0] === br &&
            colorMaskState[1] === bg &&
            colorMaskState[2] === bb &&
            colorMaskState[3] === ba
          ) return;
          colorMaskState = [br, bg, bb, ba];
          return origColorMask(br, bg, bb, ba);
        };
      }
      if (origDepthMask) {
        gl.depthMask = function (flag: boolean) {
          const bf = Boolean(flag);
          if (depthMaskState === bf) return;
          depthMaskState = bf;
          return origDepthMask(bf);
        };
      }
      if (origFrontFace) {
        gl.frontFace = function (mode: number) {
          const m = mode | 0;
          if (frontFaceState === m) return;
          frontFaceState = m;
          return origFrontFace(m);
        };
      }
      if (origCullFace) {
        gl.cullFace = function (mode: number) {
          const m = mode | 0;
          if (cullFaceState === m) return;
          cullFaceState = m;
          return origCullFace(m);
        };
      }
      if (origPixelStorei) {
        gl.pixelStorei = function (pname: number, param: any) {
          if (pname === 0x9240) unpackFlipY = Boolean(param);
          else if (pname === 0x9241) unpackPremultiply = Boolean(param);
          else if (pname === 0x0cf5) unpackAlignment = Number(param) || 4;
          return origPixelStorei(pname, param);
        };
      }
      if (origIsEnabled) {
        gl.isEnabled = function (cap: number) {
          if (capState.has(cap)) return capState.get(cap)!;
          return origIsEnabled(cap);
        };
      }
      gl.__drBoundProgram = () => boundProgram;
      gl.__drBoundTex2D = (slot: number) => boundTex2D[slot] ?? null;

      if (origGetParameter) {
        const CURRENT_PROGRAM = gl.CURRENT_PROGRAM ?? 0x8b8d;
        const ARRAY_BUFFER_BINDING = gl.ARRAY_BUFFER_BINDING ?? 0x8894;
        const ELEMENT_ARRAY_BUFFER_BINDING = gl.ELEMENT_ARRAY_BUFFER_BINDING ?? 0x8895;
        const TEXTURE_BINDING_2D = gl.TEXTURE_BINDING_2D ?? 0x8069;
        const TEXTURE_BINDING_CUBE_MAP = gl.TEXTURE_BINDING_CUBE_MAP ?? 0x8514;
        const FRAMEBUFFER_BINDING = gl.FRAMEBUFFER_BINDING ?? 0x8ca6;
        const RENDERBUFFER_BINDING = gl.RENDERBUFFER_BINDING ?? 0x8ca7;
        const VERTEX_ARRAY_BINDING = gl.VERTEX_ARRAY_BINDING ?? 0x85b5;
        const ACTIVE_TEXTURE = gl.ACTIVE_TEXTURE ?? 0x84e0;
        const VIEWPORT = gl.VIEWPORT ?? 0x0ba2;
        const SCISSOR_BOX = gl.SCISSOR_BOX ?? 0x0c10;
        const COLOR_WRITEMASK = gl.COLOR_WRITEMASK ?? 0x0c23;
        const DEPTH_WRITEMASK = gl.DEPTH_WRITEMASK ?? 0x0b72;
        const FRONT_FACE = gl.FRONT_FACE ?? 0x0b46;
        const CULL_FACE_MODE = gl.CULL_FACE_MODE ?? 0x0b45;
        const BLEND_DST_RGB = gl.BLEND_DST_RGB ?? 0x80c8;
        const BLEND_SRC_RGB = gl.BLEND_SRC_RGB ?? 0x80c9;
        const BLEND_DST_ALPHA = gl.BLEND_DST_ALPHA ?? 0x80ca;
        const BLEND_SRC_ALPHA = gl.BLEND_SRC_ALPHA ?? 0x80cb;
        const BLEND_EQUATION_RGB = gl.BLEND_EQUATION_RGB ?? 0x8009;
        const BLEND_EQUATION_ALPHA = gl.BLEND_EQUATION_ALPHA ?? 0x883d;
        gl.getParameter = function (pname: number) {
          switch (pname) {
            case CURRENT_PROGRAM: return boundProgram;
            case ARRAY_BUFFER_BINDING: return boundArrayBuf;
            case ELEMENT_ARRAY_BUFFER_BINDING: return boundElemBuf;
            case TEXTURE_BINDING_2D: return boundTex2D[activeTexSlot] ?? null;
            case TEXTURE_BINDING_CUBE_MAP: return boundTexCube[activeTexSlot] ?? null;
            case FRAMEBUFFER_BINDING: return webglDrawFbo;
            case RENDERBUFFER_BINDING: return boundRenderbuffer;
            case VERTEX_ARRAY_BINDING: return boundVao;
            case ACTIVE_TEXTURE: return TEXTURE0 + activeTexSlot;
            case VIEWPORT: {
              if (lastGlViewport) return new Int32Array(lastGlViewport);
              const vp = refreshViewport();
              return new Int32Array([0, 0, vp.gw, vp.gh]);
            }
            case SCISSOR_BOX: {
              if (lastScissor) return new Int32Array(lastScissor);
              const vp = refreshViewport();
              return new Int32Array([0, 0, vp.gw, vp.gh]);
            }
            case SCISSOR_TEST: return scissorEnabled;
            case BLEND:
            case CULL_FACE:
            case DEPTH_TEST:
            case STENCIL_TEST:
              return capState.get(pname) ?? false;
            case COLOR_WRITEMASK: return colorMaskState.slice();
            case DEPTH_WRITEMASK: return depthMaskState;
            case FRONT_FACE: return frontFaceState;
            case CULL_FACE_MODE: return cullFaceState;
            case BLEND_SRC_RGB: return blendSrcRgb;
            case BLEND_DST_RGB: return blendDstRgb;
            case BLEND_SRC_ALPHA: return blendSrcAlpha;
            case BLEND_DST_ALPHA: return blendDstAlpha;
            case BLEND_EQUATION_RGB: return blendEqRgb;
            case BLEND_EQUATION_ALPHA: return blendEqAlpha;
            case 0x9240: return unpackFlipY;
            case 0x9241: return unpackPremultiply;
            case 0x0cf5: return unpackAlignment;
            default: return origGetParameter(pname);
          }
        };
      }
      const origRbStorage = typeof gl.renderbufferStorage === 'function'
        ? gl.renderbufferStorage.bind(gl)
        : null;
      const origRbStorageMs = typeof gl.renderbufferStorageMultisample === 'function'
        ? gl.renderbufferStorageMultisample.bind(gl)
        : null;
      const origDrawElements = typeof gl.drawElements === 'function' ? gl.drawElements.bind(gl) : null;
      const origDrawArrays = typeof gl.drawArrays === 'function' ? gl.drawArrays.bind(gl) : null;
      const origLinkProgram = typeof gl.linkProgram === 'function' ? gl.linkProgram.bind(gl) : null;

      let glDrawCount = 0;
      let glTexUploadCount = 0;
      let glTexUploadMs = 0;
      let glShaderCount = 0; // compiled and linked while playing: a stall each time
      let glShaderMs = 0;
      let glTexUploadMaxMs = 0;
      let glTexUploadMaxPx = 0;
      let glRbFixCount = 0;

      // OpenGL ES 3.0 requires sized internal formats for glRenderbufferStorage (unlike
      // WebGL1/ANGLE which accepts unsized GL_DEPTH_STENCIL = 0x84F9). PIXI v5 passes
      // gl.DEPTH_STENCIL for every FilterSystem/ColorFilter offscreen FBO — passing 0x84F9
      // raw to GLES3 fails with GL_INVALID_ENUM and makes every offscreen FBO incomplete!
      const mapRenderbufferFormat = (internalFormat: number): number => {
        switch (internalFormat) {
          case 0x84f9: // GL_DEPTH_STENCIL -> GL_DEPTH24_STENCIL8
            glRbFixCount++;
            return gl.DEPTH24_STENCIL8 ?? 0x88f0;
          case 0x1902: // GL_DEPTH_COMPONENT -> GL_DEPTH_COMPONENT16
            glRbFixCount++;
            return gl.DEPTH_COMPONENT16 ?? 0x81a5;
          case 0x1901: // GL_STENCIL_INDEX -> GL_STENCIL_INDEX8
            glRbFixCount++;
            return gl.STENCIL_INDEX8 ?? 0x8d48;
          case 0x1908: // GL_RGBA -> GL_RGBA8
            glRbFixCount++;
            return gl.RGBA8 ?? 0x8058;
          case 0x1907: // GL_RGB -> GL_RGB8
            glRbFixCount++;
            return gl.RGB8 ?? 0x8051;
          default:
            return internalFormat;
        }
      };

      if (origRbStorage) {
        gl.renderbufferStorage = function (target: number, internalFormat: number, w: number, h: number) {
          return origRbStorage(target, mapRenderbufferFormat(internalFormat), Math.max(1, w | 0), Math.max(1, h | 0));
        };
      }
      if (origRbStorageMs) {
        gl.renderbufferStorageMultisample = function (
          target: number,
          samples: number,
          internalFormat: number,
          w: number,
          h: number,
        ) {
          return origRbStorageMs(target, samples, mapRenderbufferFormat(internalFormat), Math.max(1, w | 0), Math.max(1, h | 0));
        };
      }
      if (origDrawElements) {
        gl.drawElements = function (mode: number, count: number, type: number, offset: number) {
          glDrawCount++;
          return origDrawElements(mode, count, type, offset);
        };
      }
      if (origDrawArrays) {
        gl.drawArrays = function (mode: number, first: number, count: number) {
          glDrawCount++;
          return origDrawArrays(mode, first, count);
        };
      }
      if (origLinkProgram) {
        gl.linkProgram = function (program: any) {
          const res = origLinkProgram(program);
          try {
            if (!gl.getProgramParameter(program, gl.LINK_STATUS ?? 0x8b82)) {
              const info = gl.getProgramInfoLog?.(program) || '(no program log)';
              log(`[webgl] linkProgram FAILED: ${info}`);
            }
          } catch { /* ignore */ }
          return res;
        };
      }
      // One-shot GL error tracer: the periodic perf check only sees that SOME call failed since the
      // last check (e.g. glErr=0x501). The first time that happens, check getError() after every GL call
      // for ~10 s and log each distinct failing call with its arguments, then restore the originals.
      const origGetError = typeof gl.getError === 'function' ? gl.getError.bind(gl) : null;
      let errTraceState: 'idle' | 'tracing' | 'done' = 'idle';
      const describeGlArg = (a: any): string => {
        if (a === null || a === undefined) return String(a);
        if (typeof a === 'number') return Number.isInteger(a) && a > 255 ? `0x${a.toString(16)}` : String(a);
        if (typeof a === 'boolean' || typeof a === 'string') return String(a);
        if (ArrayBuffer.isView(a)) return `${a.constructor?.name}[${(a as any).length}]`;
        if (a instanceof ArrayBuffer) return `ArrayBuffer[${a.byteLength}]`;
        return a.constructor?.name || typeof a;
      };
      const startErrTrace = () => {
        if (errTraceState !== 'idle' || !origGetError) return;
        errTraceState = 'tracing';
        const saved = new Map<string, any>();
        const seen = new Set<string>();
        let logged = 0;
        const keys = new Set<string>();
        for (let o = gl; o && o !== Object.prototype; o = Object.getPrototypeOf(o)) {
          for (const k of Object.getOwnPropertyNames(o)) keys.add(k);
        }
        for (const k of keys) {
          if (k === 'getError' || k.startsWith('__dr') || k === 'constructor') continue;
          let fn: any;
          try { fn = gl[k]; } catch { continue; }
          if (typeof fn !== 'function') continue;
          saved.set(k, Object.prototype.hasOwnProperty.call(gl, k) ? fn : undefined);
          gl[k] = function (...args: any[]) {
            const r = fn.apply(gl, args);
            const e = origGetError();
            if (e && logged < 12) {
              const sig = `${k}:${e}`;
              if (!seen.has(sig)) {
                seen.add(sig);
                logged++;
                let extra = '';
                if (k === 'bufferSubData' || k === 'bufferData') {
                  try {
                    const target = args[0];
                    const size = gl.getBufferParameter?.(target, gl.BUFFER_SIZE ?? 0x8764);
                    extra = ` boundBufferSize=${size}`;
                  } catch { /* ignore */ }
                }
                log(`[webgl] GL error 0x${(e >>> 0).toString(16)} from ${k}(${args.map(describeGlArg).join(', ')})${extra}`);
              }
            }
            return r;
          };
        }
        log('[webgl] GL error seen -> tracing failing GL calls for ~10s');
        setTimeout(() => {
          for (const [k, fn] of saved) {
            if (fn === undefined) delete gl[k];
            else gl[k] = fn;
          }
          errTraceState = 'done';
          log(`[webgl] GL error trace finished (${seen.size} distinct failing call(s))`);
        }, 10000);
      };
      // Cheap per-frame counters (no getError round trip): [uploads, uploadMs, maxUploadMs, maxUploadPx]
      gl.__drTexCounters = () => [glTexUploadCount, glTexUploadMs, glTexUploadMaxMs, glTexUploadMaxPx, glShaderCount, glShaderMs];
      gl.__drResetTexMax = () => {
        glTexUploadMaxMs = 0;
        glTexUploadMaxPx = 0;
      };
      gl.__drGetStats = () => {
        const err = origGetError ? origGetError() : -1;
        if (err > 0) startErrTrace();
        return {
          draws: glDrawCount,
          texUploads: glTexUploadCount,
          texUploadMs: glTexUploadMs,
          texUploadMaxMs: glTexUploadMaxMs,
          texUploadMaxPx: glTexUploadMaxPx,
          rbFixes: glRbFixCount,
          err,
        };
      };

      const FRAMEBUFFER = gl.FRAMEBUFFER ?? 0x8d40;
      const DRAW_FRAMEBUFFER = gl.DRAW_FRAMEBUFFER ?? 0x8ca9;

      const getGlScreenW = (): number =>
        gl.drawingBufferWidth > 0 ? gl.drawingBufferWidth : (screenSurface.width || 1280);
      const getGlScreenH = (): number =>
        gl.drawingBufferHeight > 0 ? gl.drawingBufferHeight : (screenSurface.height || 720);

      const mappedRect: [number, number, number, number] = [0, 0, 0, 0];
      const mapScreenRect = (x: number, y: number, w: number, h: number): [number, number, number, number] => {
        const gameVp = refreshViewport();
        const fullW = getGlScreenW();
        const fullH = getGlScreenH();
        const vpx = webglFullScreenOverlay ? 0 : gameVp.x;
        const vpy = webglFullScreenOverlay ? 0 : gameVp.y;
        const vpw = webglFullScreenOverlay ? fullW : gameVp.w;
        const vph = webglFullScreenOverlay ? fullH : gameVp.h;
        const gw = Math.max(1, gameVp.gw);
        const gh = Math.max(1, gameVp.gh);
        const sx = vpw / gw;
        const sy = vph / gh;
        const glBaseY = fullH - (vpy + vph);
        const cw = Math.max(0, Number(w) || 0);
        const ch = Math.max(0, Number(h) || 0);
        mappedRect[0] = Math.round(vpx + (Number(x) || 0) * sx);
        mappedRect[1] = Math.round(glBaseY + (Number(y) || 0) * sy);
        mappedRect[2] = cw > 0 ? Math.max(1, Math.round(cw * sx)) : 0;
        mappedRect[3] = ch > 0 ? Math.max(1, Math.round(ch * sy)) : 0;
        return mappedRect;
      };

      const syncViewportForCurrentFbo = () => {
        if (!lastGlViewport) {
          if (!webglDrawFbo && !webglRawViewport) {
            const vp = refreshViewport();
            const [rx, ry, rw, rh] = mapScreenRect(0, 0, vp.gw, vp.gh);
            origViewport(rx, ry, rw, rh);
          }
          return;
        }
        const [vx, vy, vw, vh] = lastGlViewport;
        if (webglDrawFbo || webglRawViewport) {
          origViewport(vx, vy, vw, vh);
        } else {
          const [rx, ry, rw, rh] = mapScreenRect(vx, vy, vw, vh);
          origViewport(rx, ry, rw, rh);
        }
      };

      const syncScissorForCurrentFbo = () => {
        if (!lastScissor) return;
        const [sx, sy, sw, sh] = lastScissor;
        if (webglDrawFbo || webglRawViewport) {
          origScissor(sx, sy, sw, sh);
        } else {
          const [rx, ry, rw, rh] = mapScreenRect(sx, sy, sw, sh);
          origScissor(rx, ry, rw, rh);
        }
      };

      gl.__drSetRawViewport = (raw: boolean) => {
        webglRawViewport = raw;
      };
      /** Draws `draw()` with the game's coordinate space stretched over the whole screen. */
      gl.__drWithFullScreenViewport = (draw: () => void) => {
        webglFullScreenOverlay = true;
        try {
          syncViewportForCurrentFbo();
          if (scissorEnabled) syncScissorForCurrentFbo();
          draw();
        } finally {
          webglFullScreenOverlay = false;
          syncViewportForCurrentFbo();
          if (scissorEnabled) syncScissorForCurrentFbo();
        }
      };
      gl.__drSyncViewport = () => {
        syncViewportForCurrentFbo();
        if (scissorEnabled) syncScissorForCurrentFbo();
      };
      gl.__drClearScreen = () => {
        glFrameId = (glFrameId + 1) | 0;
        const prevRaw = webglRawViewport;
        webglRawViewport = true;
        try {
          origBindFb(FRAMEBUFFER, null);
          webglDrawFbo = null;
          if (origDisable) origDisable(SCISSOR_TEST);
          else gl.disable(SCISSOR_TEST);
          origViewport(0, 0, getGlScreenW(), getGlScreenH());
          gl.clearColor(0, 0, 0, 1);
          gl.clear((gl.COLOR_BUFFER_BIT ?? 0x4000) | (gl.DEPTH_BUFFER_BIT ?? 0x0100) | (gl.STENCIL_BUFFER_BIT ?? 0x0400));
        } finally {
          webglRawViewport = prevRaw;
        }
        // Restore mapped game viewport & scissor state so PIXI v5's cached GL state stays in sync.
        syncViewportForCurrentFbo();
        if (scissorEnabled) {
          if (origEnable) origEnable(SCISSOR_TEST);
          else gl.enable(SCISSOR_TEST);
          syncScissorForCurrentFbo();
        }
      };

      if (origEnable) {
        gl.enable = function (cap: number) {
          if (cap === SCISSOR_TEST) {
            scissorEnabled = true;
            capState.set(SCISSOR_TEST, true);
            syncScissorForCurrentFbo();
            return origEnable(cap);
          }
          if (capState.has(cap)) {
            if (capState.get(cap) === true) return;
            capState.set(cap, true);
          }
          return origEnable(cap);
        };
      }
      if (origDisable) {
        gl.disable = function (cap: number) {
          if (cap === SCISSOR_TEST) {
            scissorEnabled = false;
            capState.set(SCISSOR_TEST, false);
            return origDisable(cap);
          }
          if (capState.has(cap)) {
            if (capState.get(cap) === false) return;
            capState.set(cap, false);
          }
          return origDisable(cap);
        };
      }

      gl.bindFramebuffer = function (target: number, fb: any) {
        const prevIsScreen = !webglDrawFbo;
        if (target === FRAMEBUFFER || target === DRAW_FRAMEBUFFER) {
          webglDrawFbo = fb || null;
        }
        const res = origBindFb(target, fb);
        const nowIsScreen = !webglDrawFbo;
        if ((target === FRAMEBUFFER || target === DRAW_FRAMEBUFFER) && prevIsScreen !== nowIsScreen) {
          // PIXI v5 FramebufferSystem caches its logical viewport (0, 0, gw, gh) and skips calling
          // gl.viewport() when switching between FBO 0 and a same-sized offscreen FBO (e.g. ColorFilter).
          // Re-project both viewport and scissor immediately on every screen <-> offscreen FBO switch!
          syncViewportForCurrentFbo();
          if (lastScissor) syncScissorForCurrentFbo();
        }
        return res;
      };

      gl.viewport = function (x: number, y: number, w: number, h: number) {
        const cx = Math.round(Number(x) || 0);
        const cy = Math.round(Number(y) || 0);
        const cw = Math.max(0, Math.round(Number(w) || 0));
        const ch = Math.max(0, Math.round(Number(h) || 0));
        if (webglRawViewport) {
          return origViewport(cx, cy, cw, ch);
        }
        lastGlViewport = [cx, cy, cw, ch];
        if (webglDrawFbo) {
          return origViewport(cx, cy, cw, ch);
        }
        const [rx, ry, rw, rh] = mapScreenRect(cx, cy, cw, ch);
        return origViewport(rx, ry, rw, rh);
      };

      gl.scissor = function (x: number, y: number, w: number, h: number) {
        const cx = Math.round(Number(x) || 0);
        const cy = Math.round(Number(y) || 0);
        const cw = Math.max(0, Math.round(Number(w) || 0));
        const ch = Math.max(0, Math.round(Number(h) || 0));
        if (webglRawViewport) {
          return origScissor(cx, cy, cw, ch);
        }
        lastScissor = [cx, cy, cw, ch];
        if (webglDrawFbo) {
          return origScissor(cx, cy, cw, ch);
        }
        const [rx, ry, rw, rh] = mapScreenRect(cx, cy, cw, ch);
        return origScissor(rx, ry, rw, rh);
      };

      // Unwrap CanvasNode / OffscreenCanvas / native Image so C++ `texImage2DSource` uploads
      // premultiplied BGRA8 directly via ARM64 NEON with zero intermediate OffscreenCanvas or
      // getImageData float-division allocations!
      const unwrapNativeTexSource = (src: any): any | null => {
        if (!src || typeof src !== 'object' || ArrayBuffer.isView(src) || src instanceof VideoNode) return null;
        if (src instanceof CanvasNode) return src.surface();
        if (typeof OffscreenCanvas !== 'undefined' && src instanceof OffscreenCanvas) return src;
        if (typeof src.width === 'number' && typeof src.height === 'number' && !('data' in src)) return src;
        return null;
      };

      // Fallback CanvasNode / OffscreenCanvas -> Uint8Array RGBA extraction when native fast-path is absent.
      const extractCanvasPixels = (src: any): { data: Uint8Array; w: number; h: number } | null => {
        if (!src || typeof src !== 'object') return null;
        let surf: any = null;
        if (src instanceof CanvasNode) {
          surf = src.surface();
        } else if (typeof OffscreenCanvas !== 'undefined' && src instanceof OffscreenCanvas) {
          surf = src;
        } else {
          return null;
        }
        const w = Math.max(1, surf.width | 0);
        const h = Math.max(1, surf.height | 0);
        const ctx2d = surf.getContext('2d');
        const id = ctx2d.getImageData(0, 0, w, h);
        return {
          data: new Uint8Array(id.data.buffer, id.data.byteOffset, id.data.byteLength),
          w,
          h,
        };
      };

      // WebGL here takes images and canvases, not the native video player: the current frame is drawn
      // into a canvas per video first (PIXI video textures: A Simple Life's title movie).
      const videoFrames = new WeakMap<object, any>();
      const videoFrameCanvas = (node: any): any | null => {
        const v = node.nativeVideo;
        const w = v?.videoWidth | 0;
        const h = v?.videoHeight | 0;
        if (!v || w <= 0 || h <= 0 || typeof OffscreenCanvas === 'undefined') return null;
        let c = videoFrames.get(node);
        if (!c || c.width !== w || c.height !== h) {
          c = new OffscreenCanvas(w, h);
          videoFrames.set(node, c);
        }
        try {
          const ctx = c.getContext('2d');
          ctx.clearRect(0, 0, w, h);
          ctx.drawImage(v, 0, 0, w, h);
        } catch {
          return null;
        }
        return c;
      };

      // The native player's frame has the pixel layout of an image: upload it without the canvas in between.
      const nativeVideoOf = (node: any): any | null => {
        const v = node.nativeVideo;
        return v && (v.videoWidth | 0) > 0 && (v.videoHeight | 0) > 0 ? v : null;
      };
      let videoDirect = false;
      const noteVideoDirect = () => {
        if (videoDirect) return;
        videoDirect = true;
        log('[webgl] video frames uploaded without a canvas in between');
      };

      const texImage2DInner = function (...args: any[]): any {
        const last = args[args.length - 1];
        if (last instanceof VideoNode) {
          const v = nativeTexImage2DSource && args.length === 6 ? nativeVideoOf(last) : null;
          if (v && nativeTexImage2DSource(args[0], args[1], args[2], args[3], args[4], v) === true) {
            noteVideoDirect();
            return;
          }
          const frame = videoFrameCanvas(last);
          const copy = args.slice();
          if (frame) {
            copy[copy.length - 1] = frame;
            return texImage2DInner(...copy);
          }
          // no frame yet: a 1x1 transparent texture (or the given size, empty) until the video has one
          if (args.length === 6) return origTexImage2D(args[0], args[1], args[2], 1, 1, 0, args[3], args[4], new Uint8Array(4));
          copy[copy.length - 1] = null;
          return origTexImage2D(...copy);
        }
        if (nativeTexImage2DSource) {
          const nativeSrc = unwrapNativeTexSource(last);
          if (nativeSrc) {
            if (args.length === 6) {
              if (nativeTexImage2DSource(args[0], args[1], args[2], args[3], args[4], nativeSrc) === true) return;
            } else if (
              args.length === 9 &&
              args[3] === nativeSrc.width &&
              args[4] === nativeSrc.height &&
              args[5] === 0
            ) {
              if (nativeTexImage2DSource(args[0], args[1], args[2], args[6], args[7], nativeSrc) === true) return;
            }
          }
        }
        const px = extractCanvasPixels(last);
        if (px) {
          if (args.length === 6) {
            return origTexImage2D(args[0], args[1], args[2], px.w, px.h, 0, args[3], args[4], px.data);
          }
          const copy = args.slice();
          copy[copy.length - 1] = px.data;
          return origTexImage2D(...copy);
        }
        return origTexImage2D(...args);
      };

      const texSubImage2DInner = function (...args: any[]): any {
        const last = args[args.length - 1];
        if (last instanceof VideoNode) {
          const v = nativeTexSubImage2DSource && args.length === 7 ? nativeVideoOf(last) : null;
          if (v && nativeTexSubImage2DSource(args[0], args[1], args[2], args[3], args[4], args[5], v) === true) {
            noteVideoDirect();
            return;
          }
          const frame = videoFrameCanvas(last);
          if (!frame) return undefined; // nothing new to show yet
          const copy = args.slice();
          copy[copy.length - 1] = frame;
          return texSubImage2DInner(...copy);
        }
        if (nativeTexSubImage2DSource) {
          const nativeSrc = unwrapNativeTexSource(last);
          if (nativeSrc) {
            if (args.length === 7) {
              if (nativeTexSubImage2DSource(args[0], args[1], args[2], args[3], args[4], args[5], nativeSrc) === true) return;
            } else if (
              args.length === 9 &&
              args[4] === nativeSrc.width &&
              args[5] === nativeSrc.height
            ) {
              if (nativeTexSubImage2DSource(args[0], args[1], args[2], args[3], args[6], args[7], nativeSrc) === true) return;
            }
          }
        }
        const px = extractCanvasPixels(last);
        if (px) {
          if (args.length === 7) {
            return origTexSubImage2D(args[0], args[1], args[2], args[3], px.w, px.h, args[4], args[5], px.data);
          }
          const copy = args.slice();
          copy[copy.length - 1] = px.data;
          return origTexSubImage2D(...copy);
        }
        return origTexSubImage2D(...args);
      };

      // Time every texture upload: canvas-backed textures (text, lighting layers) are converted to
      // pixels here, and a large one costs tens of ms -> shows up as periodic frame hitches.
      // texImage2D(target, level, ifmt, w, h, border, fmt, type, pixels) / texSubImage2D(target, level,
      // x, y, w, h, fmt, type, pixels); the 6/7-argument forms take a canvas/image source last.
      const uploadSize = (args: any[], sub: boolean): number => {
        const last = args[args.length - 1];
        if (last && typeof last.width === 'number' && typeof last.height === 'number') return last.width * last.height;
        if (args.length < 9) return 0;
        const w = Number(args[sub ? 4 : 3]) || 0;
        const h = Number(args[sub ? 5 : 4]) || 0;
        return w * h;
      };
      const timedUpload = (inner: (...a: any[]) => any, sub: boolean) => function (...args: any[]) {
        glTexUploadCount++;
        const t0 = performance.now();
        try {
          return inner(...args);
        } finally {
          const ms = performance.now() - t0;
          glTexUploadMs += ms;
          if (ms > glTexUploadMaxMs) {
            glTexUploadMaxMs = ms;
            glTexUploadMaxPx = uploadSize(args, sub);
          }
        }
      };
      for (const name of ['compileShader', 'linkProgram', 'getProgramParameter', 'readPixels']) {
        const orig = typeof gl[name] === 'function' ? gl[name].bind(gl) : null;
        if (!orig) continue;
        gl[name] = function (...args: any[]) {
          const t0 = performance.now();
          try {
            return orig(...args);
          } finally {
            if (name !== 'getProgramParameter') glShaderCount++;
            glShaderMs += performance.now() - t0;
          }
        };
      }
      gl.texImage2D = timedUpload(texImage2DInner, false);
      gl.texSubImage2D = timedUpload(texSubImage2DInner, true);

      gl.getContextAttributes = () => ({
        alpha: true,
        antialias: false,
        depth: true,
        desynchronized: false,
        failIfMajorPerformanceCaveat: false,
        powerPreference: 'high-performance',
        premultipliedAlpha: true,
        preserveDrawingBuffer: false,
        stencil: true,
      });

      // Expose safe WebGL1 extension aliases for PIXI v4 & Live2D Cubism 4.
      // Deliberately omit OES_vertex_array_object so PIXI v4 uses its non-VAO path and
      // WebGL1-era Live2D Cubism shaders (which never call bindVertexArray) cannot corrupt
      // a still-bound PIXI VAO! (PIXI v5 uses WebGL2 core createVertexArray directly.)
      const origGetExt = typeof gl.getExtension === 'function' ? gl.getExtension.bind(gl) : null;
      const instExt = typeof gl.drawElementsInstanced === 'function' ? {
        VERTEX_ATTRIB_ARRAY_DIVISOR_ANGLE: gl.VERTEX_ATTRIB_ARRAY_DIVISOR ?? 0x88fe,
        drawArraysInstancedANGLE: (m: number, f: number, c: number, p: number) => gl.drawArraysInstanced(m, f, c, p),
        drawElementsInstancedANGLE: (m: number, c: number, t: number, o: number, p: number) => gl.drawElementsInstanced(m, c, t, o, p),
        vertexAttribDivisorANGLE: (i: number, d: number) => gl.vertexAttribDivisor(i, d),
      } : null;
      gl.getExtension = function (name: string) {
        const lower = String(name ?? '').toLowerCase();
        if (lower === 'angle_instanced_arrays' && instExt) return instExt;
        if (lower === 'oes_element_index_uint') return {};
        if (lower === 'webgl_depth_texture') return { UNSIGNED_INT_24_8_WEBGL: gl.UNSIGNED_INT_24_8 ?? 0x84fa };
        if (lower === 'webgl_lose_context') return { loseContext() {}, restoreContext() {} };
        return origGetExt ? origGetExt(name) : null;
      };

      try {
        Object.defineProperty(gl, 'canvas', {
          configurable: true,
          get: () => gameCanvas || screenSurface,
        });
      } catch { /* ignore */ }
      log(`[webgl] Hardware WebGL2 (OunceVK ES3) initialized (${screenSurface.width}x${screenSurface.height})`);
    }
    return gl;
  }

  function applyFilterMode(ctx: any, logicalSmoothing: boolean, isSharpTile = false): void {
    if (!ctx) return;
    switch (filterMode) {
      case 'nearest':
        ctx.imageSmoothingEnabled = false;
        break;
      case 'bilinear':
        ctx.imageSmoothingEnabled = true;
        ctx.imageSmoothingQuality = 'low';
        break;
      case 'trilinear':
        ctx.imageSmoothingEnabled = true;
        ctx.imageSmoothingQuality = 'medium';
        break;
      case 'bicubic':
        ctx.imageSmoothingEnabled = true;
        ctx.imageSmoothingQuality = 'high';
        break;
      case 'auto':
      default:
        if (displayMode === 'pixel') {
          ctx.imageSmoothingEnabled = logicalSmoothing;
          ctx.imageSmoothingQuality = 'low';
        } else if (isSharpTile) {
          // Map tilemap layers & tileset events use NEAREST in FIT/STRETCH to prevent
          // any 1px bilinear tile/quadrant seam lines, while menus/text/battles stay BILINEAR.
          ctx.imageSmoothingEnabled = false;
        } else {
          ctx.imageSmoothingEnabled = true;
          ctx.imageSmoothingQuality = 'low';
        }
        break;
    }
  }
  let vpSx = lastViewport.w / Math.max(1, lastViewport.gw);
  let vpSy = lastViewport.h / Math.max(1, lastViewport.gh);
  let viewportDirty = true;
  let letterboxDirty = true;
  let inDirectFrame = false;
  const activeVideos = new Set<VideoNode>();

  let lastLoggedVpKey = '';

  function refreshViewport(): ViewportRect {
    const sw = (enableWebGL && webglCtx?.drawingBufferWidth > 0) ? webglCtx.drawingBufferWidth : screenSurface.width;
    const sh = (enableWebGL && webglCtx?.drawingBufferHeight > 0) ? webglCtx.drawingBufferHeight : screenSurface.height;
    const gw = gameCanvas?.width || 816;
    const gh = gameCanvas?.height || 624;
    if (
      viewportDirty ||
      lastViewport.gw !== gw ||
      lastViewport.gh !== gh ||
      (sw > 0 && sh > 0 && (lastViewport.w > sw || lastViewport.h > sh))
    ) {
      lastViewport = computeViewport(gw, gh, sw, sh, displayMode);
      vpSx = lastViewport.w / Math.max(1, gw);
      vpSy = lastViewport.h / Math.max(1, gh);
      viewportDirty = false;
      letterboxDirty = true;
      const vpKey = `${displayMode}|${gw}x${gh}|${sw}x${sh}|${lastViewport.x},${lastViewport.y},${lastViewport.w}x${lastViewport.h}`;
      if (vpKey !== lastLoggedVpKey && gameCanvas) {
        lastLoggedVpKey = vpKey;
        log(`[viewport] mode=${displayMode} game=${gw}x${gh} screen=${sw}x${sh} -> (${lastViewport.x},${lastViewport.y} ${lastViewport.w}x${lastViewport.h})`);
      }
    }
    return lastViewport;
  }

  function clearLetterboxIfNeeded(vp: ViewportRect) {
    if (!letterboxDirty || !screenCtx) return;
    letterboxDirty = false;
    const sw = screenSurface.width;
    const sh = screenSurface.height;
    if (vp.x > 0 || vp.y > 0 || vp.w < sw || vp.h < sh) {
      screenCtx.save();
      screenCtx.setTransform(1, 0, 0, 1, 0, 0);
      screenCtx.globalAlpha = 1;
      screenCtx.globalCompositeOperation = 'source-over';
      screenCtx.fillStyle = '#000000';
      if (vp.y > 0) screenCtx.fillRect(0, 0, sw, vp.y);
      if (vp.y + vp.h < sh) screenCtx.fillRect(0, vp.y + vp.h, sw, sh - (vp.y + vp.h));
      if (vp.x > 0) screenCtx.fillRect(0, vp.y, vp.x, vp.h);
      if (vp.x + vp.w < sw) screenCtx.fillRect(vp.x + vp.w, vp.y, sw - (vp.x + vp.w), vp.h);
      screenCtx.restore();
    }
  }

  const rawFetch: typeof fetch = (globalThis as any).__drNativeFetch || globalThis.fetch.bind(globalThis);
  (globalThis as any).__drNativeFetch = rawFetch;
  const NativeResponse: typeof Response = (globalThis as any).__drNativeResponse || globalThis.Response;
  (globalThis as any).__drNativeResponse = NativeResponse;
  const NativeRequest: typeof Request = (globalThis as any).__drNativeRequest || globalThis.Request;
  (globalThis as any).__drNativeRequest = NativeRequest;
  const NativeHeaders: typeof Headers = (globalThis as any).__drNativeHeaders || globalThis.Headers;
  (globalThis as any).__drNativeHeaders = NativeHeaders;

  // Ordered script queue (preserves RPG Maker MV plugin load order)
  let scriptChain: Promise<void> = Promise.resolve();
  let pendingCount = 0;
  // Where loading a batch of scripts (the plugins) spends its time; logged when the queue runs empty.
  const scriptTimes = { n: 0, wait: 0, prepare: 0, run: 0, slowest: '', slowestMs: 0, start: 0 };

  /** UTF-16 (after the BOM) in chunks: one String.fromCharCode per 8192 units, not per character. */
  function decodeUtf16(bytes: Uint8Array, bigEndian: boolean): string {
    const n = bytes.length >> 1;
    const units = new Uint16Array(n);
    for (let i = 0, j = 0; i < n; i++, j += 2) {
      units[i] = bigEndian ? (bytes[j] << 8) | bytes[j + 1] : bytes[j] | (bytes[j + 1] << 8);
    }
    const parts: string[] = [];
    for (let i = 0; i < n; i += 8192) {
      parts.push(String.fromCharCode.apply(null, units.subarray(i, Math.min(n, i + 8192)) as unknown as number[]));
    }
    return parts.join('');
  }

  function decodeScriptBytes(raw: ArrayBuffer | Uint8Array): string {
    const bytes = raw instanceof Uint8Array ? raw : new Uint8Array(raw);
    if (bytes.length >= 2 && ((bytes[0] === 0xff && bytes[1] === 0xfe) || (bytes[0] === 0xfe && bytes[1] === 0xff))) {
      return decodeUtf16(bytes.subarray(2), bytes[0] === 0xfe);
    }
    let slice = bytes;
    if (bytes.length >= 3 && bytes[0] === 0xef && bytes[1] === 0xbb && bytes[2] === 0xbf) {
      slice = bytes.subarray(3);
    }
    return new TextDecoder().decode(slice);
  }

  function sanitizeShiftJisScript(source: string): string {
    // Shift-JIS full-width space (0x81 0x40) decodes in UTF-8 as "\uFFFD@",
    // which triggers SyntaxError outside strings/comments. Replace with spaces.
    return source.replace(/\uFFFD@/g, '  ').replace(/\uFFFD/g, ' ');
  }

  const skippedScripts: string[] = [];
  const seenMissingScripts = new Set<string>();
  const seenFailedXhr = new Set<string>();

  function recordSkippedScript(path: string): void {
    const clean = path.split('/').pop() || path;
    if (!skippedScripts.includes(clean)) skippedScripts.push(clean);
  }

  function enqueueScript(path: string, onDone?: () => void, onErr?: (e: unknown) => void): Promise<void> {
    pendingCount++;
    // The file is read right away (libuv reads ahead while earlier scripts run); running stays in order on
    // scriptChain. Reading only after the previous script had run cost about one frame per plugin, since
    // nx.js runs libuv once per frame: ~3 s of a 170-plugin game's boot.
    const reading: Promise<ArrayBuffer | Uint8Array | null> = Promise.resolve().then(() => assets.read(path));
    reading.catch(() => {}); // a failed read is reported in order, below
    const job = scriptChain.then(async () => {
      const tWait = performance.now();
      if (scriptTimes.n === 0) scriptTimes.start = tWait;
      const rawBytes = await reading;
      const tRead = performance.now();
      scriptTimes.n++;
      scriptTimes.wait += tRead - tWait;
      if (!rawBytes) {
        const err = new Error(`Script not found: ${path}`);
        if (!seenMissingScripts.has(path) && seenMissingScripts.size < 40) {
          seenMissingScripts.add(path);
          log(`[script] MISSING: ${path}`);
        }
        onErr?.(err);
        return;
      }
      const bytes = rawBytes instanceof Uint8Array ? rawBytes : new Uint8Array(rawBytes);
      const nativeGlobal = nativeScriptRunner() !== null;
      let prepared = scriptCache?.lookup(path, bytes, nativeGlobal) ?? null;
      if (prepared === null) {
        prepared = filter(path, decodeScriptBytes(bytes), { nativeGlobal });
        scriptCache?.store(path, bytes, prepared, performance.now() - tRead, nativeGlobal);
      }
      const tPrep = performance.now();
      scriptTimes.prepare += tPrep - tRead;
      if (tPrep - tRead > scriptTimes.slowestMs) {
        scriptTimes.slowestMs = tPrep - tRead;
        scriptTimes.slowest = path.split('/').pop() || path;
      }
      if (prepared === null) {
        recordSkippedScript(path);
        onDone?.();
        return;
      }
      const scriptEl = new ScriptNode();
      try {
        scriptEl.src = new URL(path, 'file:///index.html').href;
      } catch {
        scriptEl.src = `file:///${path.replace(/^\/+/, '')}`;
      }
      const prevCurrentScript = document.currentScript;
      document.currentScript = scriptEl;
      const tRun = performance.now();
      try {
        try {
          runGameScript(prepared, path);
        } catch (firstErr) {
          if (firstErr instanceof SyntaxError && prepared.includes('\uFFFD')) {
            const sanitized = sanitizeShiftJisScript(prepared);
            log(`[script] retrying ${path} after Shift-JIS/non-UTF8 sanitization`);
            runGameScript(sanitized, path);
          } else {
            throw firstErr;
          }
        }
        // Protect native resourceFetch / Response / Request / Headers from top-level `function fetch()` polyfills
        // (e.g. whatwg-fetch in live2dcubismframework_custom.js) whose hoisted declarations clobber globalThis and break nx.js Image loading!
        if ((globalThis as any).fetch !== resourceFetch && (globalThis as any).fetch?.polyfill === true) {
          (globalThis as any).fetch = resourceFetch;
          if (NativeResponse) (globalThis as any).Response = NativeResponse;
          if (NativeRequest) (globalThis as any).Request = NativeRequest;
          if (NativeHeaders) (globalThis as any).Headers = NativeHeaders;
          log(`[script] restored native fetch/Response after whatwg-fetch polyfill in ${path}`);
        }
        onDone?.();
      } catch (err) {
        let msg: string;
        if (err instanceof Error) {
          const header = `${err.name || 'Error'}: ${err.message || ''}`;
          const stack = err.stack || '';
          msg = stack.includes(err.message) && stack.startsWith(err.name) ? stack : `${header}\n${stack}`;
        } else {
          msg = String(err);
        }
        if (err instanceof SyntaxError) {
          const hexHead = Array.from(bytes.subarray(0, 16))
            .map((b) => b.toString(16).padStart(2, '0'))
            .join(' ');
          log(`[script] ERROR in ${path}: ${msg} (len=${bytes.length}, head=${hexHead}, hasFFFD=${prepared.includes('\uFFFD')})`);
        } else {
          log(`[script] ERROR in ${path}: ${msg}`);
        }
        onErr?.(err);
      } finally {
        document.currentScript = prevCurrentScript;
        scriptTimes.run += performance.now() - tRun;
      }
    }).finally(() => {
      pendingCount--;
      if (pendingCount === 0 && scriptTimes.n >= 10) {
        const t = scriptTimes;
        const cacheInfo = scriptCache && (scriptCache.hits > 0 || scriptCache.stored > 0)
          ? `; prepared-script cache: ${scriptCache.hits} used (${Math.round(scriptCache.savedMs)}ms of preparing skipped), ` +
            `${scriptCache.stored} stored`
          : '';
        log(`[diag] ${t.n} scripts loaded in ${(performance.now() - t.start).toFixed(0)}ms: waiting for files ${t.wait.toFixed(0)}ms, ` +
          `preparing ${t.prepare.toFixed(0)}ms (slowest ${t.slowest} ${t.slowestMs.toFixed(0)}ms), running ${t.run.toFixed(0)}ms${cacheInfo}`);
      }
      if (pendingCount === 0) scriptCache?.flush();
      if (pendingCount === 0) Object.assign(scriptTimes, { n: 0, wait: 0, prepare: 0, run: 0, slowest: '', slowestMs: 0 });
    });
    scriptChain = job.catch(() => {});
    return job;
  }

  function createDomStyle(): Record<string, any> {
    let rawFont = '';
    const st: Record<string, any> = {
      fontStyle: 'normal',
      fontWeight: 'normal',
      fontSize: '16px',
      fontFamily: '',
      transform: '',
      transformOrigin: '',
      transformStyle: '',
      perspective: '',
      perspectiveOrigin: '',
      backfaceVisibility: '',
      opacity: '',
      visibility: '',
      display: '',
      position: '',
      left: '',
      top: '',
      right: '',
      bottom: '',
      width: '',
      height: '',
      margin: '',
      padding: '',
      zIndex: '',
      color: '',
      backgroundColor: '',
      filter: '',
      transition: '',
      animation: '',
      pointerEvents: '',
      userSelect: '',
      overflow: '',
      cssText: '',
      getPropertyValue(prop: string) { return String(st[prop] ?? ''); },
      setProperty(prop: string, val: unknown) { st[prop] = String(val ?? ''); },
      removeProperty(prop: string) { const old = String(st[prop] ?? ''); st[prop] = ''; return old; },
    };
    Object.defineProperty(st, 'font', {
      configurable: true,
      enumerable: true,
      get() {
        return rawFont;
      },
      set(v: unknown) {
        const s = String(v ?? '').trim();
        rawFont = s;
        if (!s) return;
        st.fontStyle = /\b(?:italic|oblique)\b/i.test(s) ? 'italic' : 'normal';
        const wm = /\b(bold|bolder|lighter|[1-9]00)\b/i.exec(s);
        st.fontWeight = wm ? wm[1].toLowerCase() : 'normal';
        const sm = /(\d+(?:\.\d+)?(?:px|pt|em|rem|%))(?:\s*\/\s*[^\s]+)?\s+(.+)$/i.exec(s);
        if (sm) {
          st.fontSize = sm[1];
          st.fontFamily = sm[2].trim();
        }
      },
    });
    return st;
  }

  /** `div`, `#id`, `.a.b`, `div#id.a` against a node. */
  const domMatches = (n: any, simple: string): boolean => {
    const m = /^([a-zA-Z][\w-]*|\*)?((?:[#.][\w-]+)*)$/.exec(simple);
    if (!m || !simple) return false;
    if (m[1] && m[1] !== '*' && String(n.tagName).toUpperCase() !== m[1].toUpperCase()) return false;
    const classes = String(n.className || '').split(/\s+/);
    for (const t of m[2].match(/[#.][\w-]+/g) || []) {
      if (t[0] === '#' ? n.id !== t.slice(1) : !classes.includes(t.slice(1))) return false;
    }
    return true;
  };

  // Text fields (<input type=text>, <textarea>): there is no HTML on the Switch, so focusing one opens the Switch's
  // keyboard (__drNative.swkbdPrompt) with the field's text; the typed text becomes its value, with the `input` and
  // `change` events a browser sends. Enter is not pressed: the game's own confirm button stays in charge.
  let fieldKeyboardClosedAt = 0;
  let fieldKeyboardLogged = false;
  const TEXT_INPUT_TYPES = new Set(['', 'text', 'search', 'email', 'url', 'tel', 'password']);
  const openKeyboardForField = (el: any): void => {
    const tag = String(el?.tagName ?? '');
    if (tag !== 'INPUT' && tag !== 'TEXTAREA') return;
    const type = String(el.type ?? el.attributes?.type ?? 'text').toLowerCase();
    if (tag === 'INPUT' && !TEXT_INPUT_TYPES.has(type)) return;
    if (el.disabled || el.readOnly || !el.parentNode) return;
    if (Date.now() - fieldKeyboardClosedAt < 600) return; // focused again right after closing it
    const prompt = (globalThis as any).__drNative?.swkbdPrompt;
    if (typeof prompt !== 'function') return;
    const max = Number(el.maxLength) > 0 ? Math.floor(Number(el.maxLength)) : 0;
    if (!fieldKeyboardLogged) {
      fieldKeyboardLogged = true;
      log('[compat] text field focused: the Switch keyboard opens for it');
    }
    let typed: unknown = null;
    try {
      typed = prompt(String(el.value ?? ''), max, String(el.placeholder ?? '') || 'Enter text');
    } catch { /* no keyboard */ }
    fieldKeyboardClosedAt = Date.now();
    // the last field the keyboard was used for (a game's own form plugin is confirmed afterwards: mv-compat)
    (globalThis as any).__drFieldKeyboard = { el, typed: typeof typed === 'string' ? typed : null };
    // OK on the Switch keyboard = Enter in the field, Cancel = Escape, as a player would press them in a browser:
    // name panels made of HTML (IME_NameInput) wait for exactly that. Sent once the code that focused the field
    // (often still building its panel) has returned.
    const sendKey = (key: string, keyCode: number) => {
      setTimeout(() => {
        if (!el.parentNode) return; // the panel is gone already (confirmed another way)
        for (const type of ['keydown', 'keyup']) {
          try {
            const ev: any = new Event(type);
            for (const [k, v] of [['key', key], ['code', key], ['keyCode', keyCode], ['which', keyCode],
              ['isComposing', false]] as const) {
              try { Object.defineProperty(ev, k, { value: v }); } catch { /* ignore */ }
            }
            el.dispatchEvent(ev);
          } catch { /* ignore */ }
        }
      }, 0);
    };
    if (typeof typed !== 'string') {
      sendKey('Escape', 27);
      return;
    }
    const chars = Array.from(typed.replace(tag === 'INPUT' ? /[\r\n]/g : /\r/g, ''));
    el.value = (max > 0 ? chars.slice(0, max) : chars).join('');
    for (const name of ['input', 'change']) {
      try { el.dispatchEvent(new Event(name)); } catch { /* ignore */ }
      try { el[`on${name}`]?.({ type: name, target: el, currentTarget: el }); } catch { /* ignore */ }
    }
    if (tag === 'INPUT') sendKey('Enter', 13); // in a multi-line field Enter is a new line, not OK
  };

  class DomNode extends EventTarget {
    children: DomNode[] = [];
    parentNode: DomNode | null = null;
    style: Record<string, any> = createDomStyle();
    attributes: Record<string, string> = {};
    id = '';
    className = '';
    textContent = '';
    innerHTML = '';
    innerText = '';
    constructor(public tagName: string) { super(); }

    /** Descendants matching a simple selector (`div`, `#id`, `.a.b`, `div.a`; for `x y` only `y` is checked). */
    querySelectorAll(sel?: string): any {
      const parts = String(sel ?? '').trim().split(/\s*,\s*/).filter(Boolean)
        .map((p) => p.split(/\s+|>/).filter(Boolean).pop() || '');
      const out: DomNode[] = [];
      const walk = (n: DomNode) => {
        for (const c of n.children) {
          if (parts.some((p) => domMatches(c, p))) out.push(c);
          walk(c);
        }
      };
      walk(this);
      (out as any).item = (i: number) => out[i] ?? null;
      return out;
    }
    querySelector(sel?: string): DomNode | null {
      return this.querySelectorAll(sel)[0] ?? null;
    }
    matches(sel?: string): boolean {
      return String(sel ?? '').split(',').some((p) => domMatches(this, (p.trim().split(/\s+|>/).filter(Boolean).pop() || '')));
    }

    /** `el.classList.add/remove/toggle/contains` over `className` (plugins that build HTML overlays). */
    get classList(): any {
      const node = this;
      const list = () => node.className.split(/\s+/).filter(Boolean);
      const set = (names: string[]) => { node.className = names.join(' '); };
      return {
        add: (...names: string[]) => set([...new Set([...list(), ...names.map(String)])]),
        remove: (...names: string[]) => set(list().filter((n) => !names.includes(n))),
        contains: (name: string) => list().includes(String(name)),
        toggle: (name: string, force?: boolean) => {
          const has = list().includes(String(name));
          const want = force === undefined ? !has : Boolean(force);
          if (want && !has) set([...list(), String(name)]);
          else if (!want && has) set(list().filter((n) => n !== name));
          return want;
        },
        get length() { return list().length; },
        toString: () => node.className,
      };
    }
    private _onChildInserted(child: DomNode): void {
      if (this === document.body && child instanceof CanvasNode && (child.id === 'GameCanvas' || child.id === 'gameCanvas')) {
        gameCanvas = child;
        viewportDirty = true;
        if (!enableWebGL) child.enableDirectScreen();
      }
      if (child.tagName === 'STYLE') {
        declareCssFontFaces(child.textContent || child.innerHTML);
      }
      if (child instanceof ScriptNode) {
        if (child.src) {
          void enqueueScript(
            child.src,
            () => child._fireLoad(),
            (e) => child._fireError(e),
          );
        } else {
          const inlineSource = child.textContent || child.innerHTML;
          if (inlineSource) {
            const vpath = child._url || 'inline-script.js';
            const prepared = filter(vpath, inlineSource, { nativeGlobal: nativeScriptRunner() !== null });
            if (prepared === null) {
              recordSkippedScript(vpath);
              child._fireLoad();
            } else {
              const prevScript = document.currentScript;
              document.currentScript = child;
              try {
                try {
                  runGameScript(prepared, vpath);
                } catch (firstErr) {
                  if (firstErr instanceof SyntaxError && prepared.includes('\uFFFD')) {
                    const sanitized = sanitizeShiftJisScript(prepared);
                    log(`[script] retrying ${vpath} after Shift-JIS/non-UTF8 sanitization`);
                    runGameScript(sanitized, vpath);
                  } else {
                    throw firstErr;
                  }
                }
                if ((globalThis as any).fetch !== resourceFetch && (globalThis as any).fetch?.polyfill === true) {
                  (globalThis as any).fetch = resourceFetch;
                  if (NativeResponse) (globalThis as any).Response = NativeResponse;
                  if (NativeRequest) (globalThis as any).Request = NativeRequest;
                  if (NativeHeaders) (globalThis as any).Headers = NativeHeaders;
                  log(`[script] restored native fetch/Response after whatwg-fetch polyfill in ${vpath}`);
                }
                child._fireLoad();
              } catch (err) {
                const msg = err instanceof Error ? (err.stack || `${err.name}: ${err.message}`) : String(err);
                log(`[script] ERROR in ${vpath}: ${msg}`);
                child._fireError({ target: child, error: err });
              } finally {
                document.currentScript = prevScript;
              }
            }
          }
        }
      }
    }
    appendChild<T extends DomNode>(child: T): T {
      child.parentNode = this;
      this.children.push(child);
      this._onChildInserted(child);
      return child;
    }
    insertBefore<T extends DomNode>(child: T, ref: DomNode | null): T {
      const idx = ref ? this.children.indexOf(ref) : -1;
      if (idx < 0) return this.appendChild(child);
      child.parentNode = this;
      this.children.splice(idx, 0, child);
      this._onChildInserted(child);
      return child;
    }
    removeChild<T extends DomNode>(child: T): T {
      const i = this.children.indexOf(child);
      if (i >= 0) this.children.splice(i, 1);
      child.parentNode = null;
      return child;
    }
    remove(): void {
      this.parentNode?.removeChild(this);
    }
    setAttribute(k: string, v: string): void { this.attributes[k] = String(v); }
    getAttribute(k: string): string | null { return this.attributes[k] ?? null; }
    removeAttribute(k: string): void { delete this.attributes[k]; }
    getElementsByTagName(name: string): DomNode[] {
      const upper = name.toUpperCase();
      const out: DomNode[] = [];
      for (const ch of this.children) {
        if (upper === '*' || ch.tagName === upper) out.push(ch);
        out.push(...ch.getElementsByTagName(name));
      }
      (out as any).item = (i: number) => out[i] ?? null;
      return out;
    }
    getBoundingClientRect() {
      const vp = lastViewport;
      return { x: vp.x, y: vp.y, left: vp.x, top: vp.y, right: vp.x + vp.w, bottom: vp.y + vp.h, width: vp.w, height: vp.h };
    }
    /** A text field getting focus opens the Switch keyboard (games that type into a hidden <input>). */
    focus() {
      openKeyboardForField(this);
    }
    blur() {}
    select() {}
    /** Mouse capture (MV3D's first-person camera): there is no system pointer to lock. */
    requestPointerLock() {}
    // JSON.stringify of a real element is `{}` (its properties are accessors). Live2D plugins keep the game
    // canvas in an object that goes into the save file; parentNode/children would make that circular.
    toJSON(): Record<string, never> { return {}; }
  }

  class ScriptNode extends DomNode {
    src = '';
    _url = '';
    type = 'text/javascript';
    async = false;
    onload: ((ev?: any) => void) | null = null;
    onerror: ((err: unknown) => void) | null = null;
    constructor() { super('SCRIPT'); }

    /** The script ran: `onload` and `addEventListener('load', ...)` listeners (PictureSpine waits on the latter). */
    _fireLoad(): void {
      const ev = new Event('load');
      try { this.onload?.(ev); } finally { this.dispatchEvent(ev); }
    }

    /** The script failed to load or run: `onerror` and `'error'` listeners. */
    _fireError(err: unknown): void {
      try { this.onerror?.(err); } finally { this.dispatchEvent(new Event('error')); }
    }
  }

  /**
   * HTMLVideoElement backed by nx.js's native FFmpeg `Video` class (streaming
   * directly from `sdmc:/.../www/movies/*.webm` with integrated WebAudio).
   */
  class VideoNode extends DomNode {
    static readonly HAVE_NOTHING = 0;
    static readonly HAVE_METADATA = 1;
    static readonly HAVE_CURRENT_DATA = 2;
    static readonly HAVE_FUTURE_DATA = 3;
    static readonly HAVE_ENOUGH_DATA = 4;
    readonly HAVE_NOTHING = 0;
    readonly HAVE_METADATA = 1;
    readonly HAVE_CURRENT_DATA = 2;
    readonly HAVE_FUTURE_DATA = 3;
    readonly HAVE_ENOUGH_DATA = 4;

    private _src = '';
    private _srcSet = false;
    private _loop = false;
    private _volume = 1;
    private _muted = false;
    private _playbackRate = 1;
    private _paused = true;
    private _ended = false;
    private _readyState = 0;
    private _native: any = null;
    private _fallbackTimer: any = null;
    private _width: number | null = null;
    private _height: number | null = null;

    x = 0;
    y = 0;
    scaleX = 1;
    scaleY = 1;
    autoplay = false;
    playsInline = true;
    preload = 'auto';
    onloadeddata: ((e: Event) => void) | null = null;
    onloadedmetadata: ((e: Event) => void) | null = null;
    oncanplay: ((e: Event) => void) | null = null;
    oncanplaythrough: ((e: Event) => void) | null = null;
    onended: ((e: Event) => void) | null = null;
    onerror: ((e: Event) => void) | null = null;
    onplay: ((e: Event) => void) | null = null;
    onpause: ((e: Event) => void) | null = null;

    constructor(tag = 'VIDEO') { super(tag); }

    get nativeVideo(): any { return this._native; }
    /** Number of the frame shown now (-1: not known). */
    get frameNumber(): number {
      try {
        const n = this._native?.getVideoPlaybackQuality?.()?.totalVideoFrames;
        return typeof n === 'number' ? n : -1;
      } catch { return -1; }
    }
    get videoWidth(): number { return this._native?.videoWidth || gameCanvas?.width || 816; }
    get videoHeight(): number { return this._native?.videoHeight || gameCanvas?.height || 624; }
    get width(): number { return this._width ?? this.videoWidth; }
    set width(v: number) { this._width = Number(v) || 0; }
    get height(): number { return this._height ?? this.videoHeight; }
    set height(v: number) { this._height = Number(v) || 0; }
    get paused(): boolean { return this._native ? Boolean(this._native.paused) : this._paused; }
    get ended(): boolean { return this._native ? Boolean(this._native.ended) : this._ended; }
    get readyState(): number { return this._native ? (this._native.readyState ?? this._readyState) : this._readyState; }
    get duration(): number { return this._native?.duration || 0; }
    /** TimeRanges: what was played / is loaded (Drill_TitleVideo reads `played.length`). */
    private _ranges(end: number): any {
      const has = end > 0;
      return {
        length: has ? 1 : 0,
        start: (i: number) => { if (!has || i !== 0) throw new RangeError('index'); return 0; },
        end: (i: number) => { if (!has || i !== 0) throw new RangeError('index'); return end; },
      };
    }
    get played(): any { return this._ranges(this.currentTime); }
    get buffered(): any { return this._ranges(this.readyState >= 2 ? this.duration : 0); }
    get seekable(): any { return this._ranges(this.readyState >= 1 ? this.duration : 0); }
    get currentTime(): number { return this._native?.currentTime || 0; }
    set currentTime(t: number) {
      if (this._native) {
        try { this._native.currentTime = t; } catch { /* ignore */ }
      }
    }
    get loop(): boolean { return this._loop; }
    set loop(v: boolean) {
      this._loop = Boolean(v);
      if (this._native) { try { this._native.loop = this._loop; } catch { /* ignore */ } }
    }
    get volume(): number { return this._volume; }
    set volume(v: number) {
      this._volume = Math.max(0, Math.min(1, Number(v) || 0));
      if (this._native) { try { this._native.volume = this._volume; } catch { /* ignore */ } }
    }
    get muted(): boolean { return this._muted; }
    set muted(v: boolean) {
      this._muted = Boolean(v);
      if (this._native) { try { this._native.muted = this._muted; } catch { /* ignore */ } }
    }
    get playbackRate(): number { return this._playbackRate; }
    set playbackRate(v: number) { this._playbackRate = Number(v) || 1; }

    get src(): string { return this._src; }
    set src(value: string) {
      this._srcSet = true; // like the src attribute: <source> children are not used any more
      this._src = String(value ?? '');
      this._destroyNative();
      if (!this._src) return;
      this._attachNative(this._src);
    }

    private _emit(type: string) {
      const ev = new Event(type);
      const prop = (this as any)[`on${type}`];
      if (typeof prop === 'function') {
        try { prop.call(this, ev); } catch (e) { log(`[video] on${type} error: ${String(e)}`); }
      }
      this.dispatchEvent(ev);
    }

    private _destroyNative() {
      if (this._fallbackTimer) { clearTimeout(this._fallbackTimer); this._fallbackTimer = null; }
      activeVideos.delete(this);
      if (this._native) {
        try { this._native.pause?.(); } catch { /* ignore */ }
        try { this._native.close?.(); } catch { /* ignore */ }
        this._native = null;
      }
    }

    private _attachNative(rawUrl: string) {
      const NativeVideo = NATIVE_VIDEO;
      const resolved = rawUrl.startsWith('sdmc:/')
        ? rawUrl
        : (assets.resolvePath(rawUrl) ??
          assets.resolvePath(`${rawUrl}.webm`) ??
          assets.resolvePath(`${rawUrl}.mp4`));
      if (!NativeVideo || !resolved) {
        log(`[video] fallback skip (unavailable): ${rawUrl}`);
        this._readyState = 4;
        this._ended = false;
        setTimeout(() => {
          this._emit('loadedmetadata');
          this._emit('loadeddata');
          this._emit('canplay');
          if (this.autoplay || !this._paused) {
            this._fallbackTimer = setTimeout(() => {
              this._ended = true;
              this._paused = true;
              this._emit('ended');
            }, 50);
          }
        }, 0);
        return;
      }

      try {
        const v = new NativeVideo();
        this._native = v;
        this._readyState = 0;
        this._ended = false;
        v.loop = this._loop;
        v.volume = this._volume;
        v.muted = this._muted;
        // a player that was closed or replaced (src changed, PIXI texture destroyed) can still report events:
        // the game's handlers then ran on things it had already cleared (Drill_TitleVideo on leaving the title)
        const on = (type: string, fn: (ev: any) => void) => v.addEventListener(type, (ev: any) => {
          if (this._native === v) fn(ev);
        });
        on('loadedmetadata', () => {
          this._readyState = Math.max(this._readyState, 1);
          this._emit('loadedmetadata');
        });
        on('canplay', () => {
          this._readyState = 4;
          this._emit('loadeddata');
          this._emit('canplay');
        });
        on('canplaythrough', () => {
          this._readyState = 4;
          this._emit('canplaythrough');
        });
        on('play', () => {
          this._paused = false;
          this._ended = false;
          activeVideos.add(this);
          this._emit('play');
        });
        on('pause', () => {
          this._paused = true;
          this._emit('pause');
        });
        on('ended', () => {
          this._ended = true;
          this._paused = true;
          activeVideos.delete(this);
          // Finished videos keep their native decoder until a full GC collects the element; ask the
          // engine for one at the next quiet moment (Demons Roots battles slowed from 60 to 30-43 fps
          // after a few skill cut-in videos and recovered right after a manual gc()).
          (globalThis as any).__drVideoGcWanted = true;
          this._emit('ended');
        });
        on('error', (ev: any) => {
          log(`[video] decode error for ${resolved}: ${ev?.message || 'unknown'}`);
          this._ended = true;
          this._paused = true;
          activeVideos.delete(this);
          // Fire ended after error so RPG Maker MV events never softlock waiting on a video
          this._emit('error');
          setTimeout(() => this._emit('ended'), 16);
        });
        log(`[video] loading native FFmpeg stream: ${resolved}`);
        v.src = resolved;
        if (this.autoplay) {
          void this.play();
        }
      } catch (err) {
        log(`[video] init failed for ${rawUrl}: ${String(err)}`);
        this._native = null;
        this._ended = true;
        setTimeout(() => this._emit('ended'), 16);
      }
    }

    override appendChild<T extends DomNode>(child: T): T {
      super.appendChild(child);
      if (!this._src && child.tagName === 'SOURCE') {
        const childSrc = String((child as any).src || child.attributes?.src || '');
        if (childSrc) this._src = childSrc;
      }
      return child;
    }

    load(): void {
      // `video.src = ""; video.load()` stops a video in browsers (Drill_TitleVideo on leaving the title); only a
      // video whose src was never set picks a <source> child. Loading that one again restarted the movie and its
      // 'loadedmetadata' reached the game's handlers after they had cleared their state.
      if (!this._src && !this._srcSet) {
        for (const ch of this.children) {
          if (ch.tagName === 'SOURCE') {
            const childSrc = String((ch as any).src || ch.attributes?.src || '');
            if (childSrc) {
              this._src = childSrc;
              break;
            }
          }
        }
      }
      if (this._src && !this._native) this._attachNative(this._src);
    }

    play(): Promise<void> {
      this._paused = false;
      this._ended = false;
      if (this._native) {
        activeVideos.add(this);
        return Promise.resolve(this._native.play()).catch((err) => {
          log(`[video] play rejected: ${String(err)}`);
          this._ended = true;
          this._paused = true;
          activeVideos.delete(this);
          this._emit('ended');
        });
      }
      this._fallbackTimer = setTimeout(() => {
        this._ended = true;
        this._paused = true;
        this._emit('ended');
      }, 50);
      return Promise.resolve();
    }

    pause(): void {
      this._paused = true;
      if (this._native) {
        try { this._native.pause(); } catch { /* ignore */ }
        (globalThis as any).__drVideoGcWanted = true;
      }
      activeVideos.delete(this);
    }

    forceFinish(): void {
      this._destroyNative();
      this._ended = true;
      this._paused = true;
      this._emit('ended');
    }

    canPlayType(mime: string): string {
      const m = String(mime ?? '').toLowerCase();
      if (m.includes('webm') || m.includes('mp4') || m.includes('ogg')) return 'probably';
      return '';
    }
  }

  class CanvasNode extends DomNode {
    private _w = 300;
    private _h = 150;
    private _canvas: any = null;
    private _ctx: any = null;
    direct = false;
    preserveSize = false;
    revision = 0;
    _resetDirectState: (() => void) | null = null;

    constructor() { super('CANVAS'); }

    // Graphics.pageToCanvasX / Y subtract these; without them every mouse position a plugin works out is NaN.
    get offsetLeft(): number { return 0; }
    get offsetTop(): number { return 0; }

    enableDirectScreen(): void {
      if (this.direct || !screenSurface || !screenCtx) return;
      if (this._canvas) return; // already materialized as OffscreenCanvas
      this._canvas = screenSurface;
      this.direct = true;
      viewportDirty = true;
      letterboxDirty = true;
      log(`[gpu] GameCanvas bound directly to GPU screen surface (${screenSurface.width}x${screenSurface.height})`);
    }

    get width(): number { return this._w; }
    set width(v: number) {
      const n = Math.max(0, Number(v) | 0);
      if (this.direct) {
        if (n === this._w) return;
        this._w = n;
        this.revision++;
        viewportDirty = true;
        return;
      }
      if (this.preserveSize && n === this._w) return;
      const changed = n !== this._w;
      this._w = n;
      this.revision++;
      if (this._canvas) {
        if (changed) {
          this._canvas.width = Math.max(1, n);
        } else {
          // HTML5 Canvas spec: assigning `canvas.width = canvas.width` clears the canvas and resets
          // 2D context state even when dimensions are unchanged (used by custom `Bitmap.clear()`).
          const c2d = this._canvas.getContext?.('2d');
          if (c2d) {
            c2d.setTransform?.(1, 0, 0, 1, 0, 0);
            c2d.clearRect?.(0, 0, this._canvas.width, this._canvas.height);
            c2d.globalAlpha = 1;
            c2d.globalCompositeOperation = 'source-over';
          }
        }
      }
    }

    get height(): number { return this._h; }
    set height(v: number) {
      const n = Math.max(0, Number(v) | 0);
      if (this.direct) {
        if (n === this._h) return;
        this._h = n;
        this.revision++;
        viewportDirty = true;
        return;
      }
      if (this.preserveSize && n === this._h) return;
      const changed = n !== this._h;
      this._h = n;
      this.revision++;
      if (this._canvas) {
        if (changed) {
          this._canvas.height = Math.max(1, n);
        } else {
          const c2d = this._canvas.getContext?.('2d');
          if (c2d) {
            c2d.setTransform?.(1, 0, 0, 1, 0, 0);
            c2d.clearRect?.(0, 0, this._canvas.width, this._canvas.height);
            c2d.globalAlpha = 1;
            c2d.globalCompositeOperation = 'source-over';
          }
        }
      }
    }

    surface(): any {
      if (!this._canvas) {
        this._canvas = new OffscreenCanvas(Math.max(1, this._w), Math.max(1, this._h));
      }
      return this._canvas;
    }

    getContext(kind: string): any {
      if (kind === 'webgl2' || kind === 'webgl' || kind === 'experimental-webgl') {
        if (!enableWebGL) return null;
        if (this.id === 'gameCanvas' || this.id === 'GameCanvas') {
          gameCanvas = this;
          this.direct = true;
          viewportDirty = true;
        }
        return getOrCreateWebGL2();
      }
      if (kind !== '2d') return null;
      if (this._ctx) return this._ctx;
      if (!enableWebGL && this.id === 'GameCanvas' && !this.direct && !this._canvas) {
        this.enableDirectScreen();
      }

      const target = this.direct ? screenCtx : this.surface().getContext('2d');
      if (!target) return null;
      installFontLeakGuard(target);

      const owner = this;
      let activePattern: RepeatedPattern | null = null;
      const patternStack: (RepeatedPattern | null)[] = [];
      const wrapper: Record<string, any> = {};

      const bindAll = (obj: any) => {
        if (!obj) return;
        for (const key of Object.getOwnPropertyNames(obj)) {
          if (key === 'constructor' || key in wrapper) continue;
          let val: any;
          try { val = obj[key]; } catch { continue; }
          if (typeof val === 'function') wrapper[key] = val.bind(target);
        }
      };
      bindAll(target);
      try { bindAll(Object.getPrototypeOf(target)); } catch { /* ignore */ }

      const props = [
        'strokeStyle', 'globalAlpha', 'globalCompositeOperation',
        'lineWidth', 'lineCap', 'lineJoin', 'miterLimit', 'lineDashOffset',
        'font', 'textAlign', 'textBaseline', 'direction',
        'imageSmoothingEnabled', 'imageSmoothingQuality',
        'shadowColor', 'shadowBlur', 'shadowOffsetX', 'shadowOffsetY',
        'filter',
      ];
      for (const prop of props) {
        Object.defineProperty(wrapper, prop, {
          configurable: true,
          enumerable: true,
          get: () => target[prop],
          set: (v: any) => { target[prop] = v; },
        });
      }

      Object.defineProperty(wrapper, 'fillStyle', {
        configurable: true,
        enumerable: true,
        get: () => activePattern || target.fillStyle,
        set: (v: any) => {
          if (v instanceof RepeatedPattern) {
            activePattern = v;
          } else {
            activePattern = null;
            target.fillStyle = v;
          }
        },
      });
      Object.defineProperty(wrapper, 'canvas', {
        configurable: true,
        enumerable: true,
        get: () => owner,
      });

      wrapper.createPattern = (img: any, repeat = 'repeat') => {
        const src = img instanceof CanvasNode ? img.surface() : img;
        if (!src?.width || !src?.height) return null;
        return new RepeatedPattern(src, repeat, () => (img instanceof CanvasNode ? img.revision : 0));
      };
      wrapper.save = () => { patternStack.push(activePattern); target.save(); };
      wrapper.restore = () => {
        if (patternStack.length) activePattern = patternStack.pop()!;
        target.restore();
      };
      const nativeFillRectRgba = (globalThis as any).__drNative?.fillRectRgba;
      if (typeof nativeFillRectRgba === 'function') {
        wrapper.__drFillRectRgba = (
          x: number, y: number, w: number, h: number,
          r: number, g: number, b: number, a: number,
        ) => {
          owner.revision++;
          nativeFillRectRgba(target, x, y, w, h, r, g, b, a);
        };
      }
      wrapper.fillRect = (x: number, y: number, w: number, h: number) => {
        owner.revision++;
        if (activePattern) {
          activePattern.fill(target, x, y, w, h, (cw, ch) => new OffscreenCanvas(cw, ch));
          return;
        }
        target.fillRect(x, y, w, h);
      };
      wrapper.drawImage = function (
        img: any,
        a?: any, b?: any, c?: any, d?: any, e?: any, f?: any, g?: any, h?: any,
      ) {
        owner.revision++;
        const src = img instanceof CanvasNode
          ? img.surface()
          : img instanceof VideoNode
            ? img.nativeVideo
            : img;
        if (!src) return;
        const n = arguments.length;
        if (n === 3) return target.drawImage(src, a, b);
        if (n === 5) return target.drawImage(src, a, b, c, d);
        if (n === 9) return target.drawImage(src, a, b, c, d, e, f, g, h);
        return target.drawImage.apply(target, [src, ...Array.prototype.slice.call(arguments, 1)]);
      };
      wrapper.fillText = (text: any, x: number, y: number, maxWidth?: number) => {
        owner.revision++;
        return maxWidth === undefined ? target.fillText(text, x, y) : target.fillText(text, x, y, maxWidth);
      };
      wrapper.strokeText = (text: any, x: number, y: number, maxWidth?: number) => {
        owner.revision++;
        return maxWidth === undefined ? target.strokeText(text, x, y) : target.strokeText(text, x, y, maxWidth);
      };

      // Fast scalar HarfBuzz text width binding (`__drNative.canvasContext2dMeasureTextWidth`) + memoized
      // `ctx.measureText` so direct canvas text measurement (CBR_Status_main, PIXI.Text, MV Bitmap)
      // avoids double HarfBuzz shaping, SkFont::getBounds, and 12-property V8 TextMetrics allocs,
      // while deferring to plugin text renderers (e.g. OpenTypePixelFont.js) when installed!
      const drNat = (globalThis as any).__drNative;
      const nativeMeasureWidth = typeof drNat?.canvasContext2dMeasureTextWidth === 'function'
        ? drNat.canvasContext2dMeasureTextWidth
        : (typeof (globalThis as any).$?.canvasContext2dMeasureTextWidth === 'function'
          ? (globalThis as any).$.canvasContext2dMeasureTextWidth.bind((globalThis as any).$)
          : null);
      if (nativeMeasureWidth) {
        if (!(globalThis as any).__drNativeMeasureWidthLogged) {
          (globalThis as any).__drNativeMeasureWidthLogged = true;
          log('[text] native HarfBuzz measureTextWidth active');
        }
        wrapper.__drMeasureTextWidth = (text: string): number => {
          if (typeof (target as any)._groupTextForDrawing === 'function') {
            return Number((target as any).measureText(text)?.width) || 0;
          }
          return nativeMeasureWidth(target, text);
        };
        wrapper.measureText = (text: any, maxWidth?: any) => {
          if (typeof (target as any)._groupTextForDrawing === 'function') {
            return (target as any).measureText(text, maxWidth);
          }
          const str = String(text ?? '');
          const w = str.length === 0 ? 0 : nativeMeasureWidth(target, str);
          return {
            width: w,
            actualBoundingBoxLeft: 0,
            actualBoundingBoxRight: w,
            actualBoundingBoxAscent: 0,
            actualBoundingBoxDescent: 0,
            fontBoundingBoxAscent: 0,
            fontBoundingBoxDescent: 0,
            emHeightAscent: 0,
            emHeightDescent: 0,
            hangingBaseline: 0,
            alphabeticBaseline: 0,
            ideographicBaseline: 0,
          };
        };
      } else {
        wrapper.measureText = (text: any, maxWidth?: any) => target.measureText(text, maxWidth);
        wrapper.__drMeasureTextWidth = (text: string): number => Number(target.measureText(text)?.width) || 0;
      }

      // Bounds-safe getImageData: nx.js's native canvasContext2dGetImageData underflows
      // size_t (RangeError: failed to allocate 18446744073709550904 bytes) when sx/sy are
      // negative or outside the canvas bounds (e.g. Bitmap.getAlphaPixel on hover plugins).
      const origGetImageData = typeof target.getImageData === 'function'
        ? target.getImageData.bind(target)
        : null;
      if (origGetImageData) {
        wrapper.getImageData = (sx: number, sy: number, sw: number, sh: number, settings?: any) => {
          let x = Math.trunc(Number(sx) || 0);
          let y = Math.trunc(Number(sy) || 0);
          let w = Math.trunc(Number(sw) || 0);
          let h = Math.trunc(Number(sh) || 0);
          if (w < 0) { x += w; w = -w; }
          if (h < 0) { y += h; h = -h; }
          w = Math.max(1, w);
          h = Math.max(1, h);
          const cw = Math.max(0, (owner.direct ? screenSurface.width : owner.surface().width) | 0);
          const ch = Math.max(0, (owner.direct ? screenSurface.height : owner.surface().height) | 0);
          if (x >= 0 && y >= 0 && x + w <= cw && y + h <= ch) {
            return origGetImageData(x, y, w, h, settings);
          }
          const out = new Uint8ClampedArray(w * h * 4);
          const ix0 = Math.max(0, x);
          const iy0 = Math.max(0, y);
          const ix1 = Math.min(cw, x + w);
          const iy1 = Math.min(ch, y + h);
          if (ix1 > ix0 && iy1 > iy0) {
            const sub = origGetImageData(ix0, iy0, ix1 - ix0, iy1 - iy0, settings);
            const srcData = sub.data;
            const subW = ix1 - ix0;
            const dx = ix0 - x;
            const dy = iy0 - y;
            for (let row = 0; row < iy1 - iy0; row++) {
              const sOff = row * subW * 4;
              const dOff = ((dy + row) * w + dx) * 4;
              out.set(srcData.subarray(sOff, sOff + subW * 4), dOff);
            }
          }
          const ImageDataCtor = (globalThis as any).ImageData;
          return typeof ImageDataCtor === 'function'
            ? new ImageDataCtor(out, w, h)
            : { data: out, width: w, height: h };
        };
      }

      // Direct GPU screen mode:
      // 1. Track game-space 2D affine matrix [gA, gB, gC, gD, gE, gF] so axis-aligned
      //    drawImage calls can snap both edges (gx0, gy0) and (gx1, gy1) to exact integer
      //    physical screen pixels via Math.round(vp.x + gx * vpSx). Because shared edges
      //    in game space (such as Tilemap._lowerLayer/_upperLayer 4-quadrant split at (w1, h1)
      //    and adjacent 48x48 tile events) evaluate identical floating-point numbers,
      //    their device-space edges meet at the exact same integer pixel with 0.0 sub-pixel
      //    anti-aliasing black bleed and 0px seam lines.
      // 2. Keep hardware bilinear filtering active on the direct screen surface in non-integer
      //    FIT (942x720) / STRETCH (1280x720) modes even when PIXI sets per-sprite NEAREST,
      //    eliminating 15/13 nearest-neighbor pixel-doubling stripes.
      if (owner.direct) {
        const origSetTransform = target.setTransform.bind(target);
        const origScale = target.scale.bind(target);
        const origTranslate = target.translate.bind(target);
        const origRotate = target.rotate.bind(target);
        const origTransform = target.transform.bind(target);

        let gA = 1, gB = 0, gC = 0, gD = 1, gE = 0, gF = 0;
        const matrixStack: [number, number, number, number, number, number][] = [];
        let deviceIsIdentity = false;
        let deviceMatrixDirty = false;
        let logicalSmoothing = true;
        let lastAutoSharp: boolean | null = null;

        const syncDeviceMatrix = () => {
          if (deviceIsIdentity || deviceMatrixDirty) {
            origSetTransform(
              gA * vpSx,
              gB * vpSy,
              gC * vpSx,
              gD * vpSy,
              lastViewport.x + gE * vpSx,
              lastViewport.y + gF * vpSy,
            );
            deviceIsIdentity = false;
            deviceMatrixDirty = false;
          }
        };

        owner._resetDirectState = () => {
          gA = 1; gB = 0; gC = 0; gD = 1; gE = 0; gF = 0;
          matrixStack.length = 0;
          deviceIsIdentity = false;
          deviceMatrixDirty = false;
          lastAutoSharp = null;
          applyFilterMode(target, logicalSmoothing, false);
        };

        Object.defineProperty(wrapper, 'imageSmoothingEnabled', {
          configurable: true,
          enumerable: true,
          get: () => logicalSmoothing,
          set: (v: any) => {
            logicalSmoothing = Boolean(v);
            lastAutoSharp = null;
            applyFilterMode(target, logicalSmoothing, false);
          },
        });
        Object.defineProperty(wrapper, 'imageSmoothingQuality', {
          configurable: true,
          enumerable: true,
          get: () => target.imageSmoothingQuality,
          set: () => {
            lastAutoSharp = null;
            applyFilterMode(target, logicalSmoothing, false);
          },
        });

        wrapper.save = () => {
          syncDeviceMatrix();
          patternStack.push(activePattern);
          matrixStack.push([gA, gB, gC, gD, gE, gF]);
          target.save();
        };
        wrapper.restore = () => {
          if (patternStack.length) activePattern = patternStack.pop()!;
          if (matrixStack.length) {
            const m = matrixStack.pop()!;
            gA = m[0]; gB = m[1]; gC = m[2]; gD = m[3]; gE = m[4]; gF = m[5];
          }
          target.restore();
          deviceIsIdentity = false;
          deviceMatrixDirty = true;
          lastAutoSharp = null;
          applyFilterMode(target, logicalSmoothing, false);
        };
        wrapper.setTransform = (a: number, b: number, c: number, d: number, e: number, f: number) => {
          gA = a; gB = b; gC = c; gD = d; gE = e; gF = f;
          deviceMatrixDirty = true;
        };
        wrapper.resetTransform = () => {
          gA = 1; gB = 0; gC = 0; gD = 1; gE = 0; gF = 0;
          deviceMatrixDirty = true;
        };
        wrapper.scale = (sx: number, sy: number) => {
          syncDeviceMatrix();
          gA *= sx; gB *= sx; gC *= sy; gD *= sy;
          origScale(sx, sy);
        };
        wrapper.translate = (tx: number, ty: number) => {
          syncDeviceMatrix();
          gE += gA * tx + gC * ty;
          gF += gB * tx + gD * ty;
          origTranslate(tx, ty);
        };
        wrapper.rotate = (rad: number) => {
          syncDeviceMatrix();
          const cos = Math.cos(rad);
          const sin = Math.sin(rad);
          const na = gA * cos + gC * sin;
          const nb = gB * cos + gD * sin;
          const nc = gA * -sin + gC * cos;
          const nd = gB * -sin + gD * cos;
          gA = na; gB = nb; gC = nc; gD = nd;
          origRotate(rad);
        };
        wrapper.transform = (a: number, b: number, c: number, d: number, e: number, f: number) => {
          syncDeviceMatrix();
          const na = gA * a + gC * b;
          const nb = gB * a + gD * b;
          const nc = gA * c + gC * d;
          const nd = gB * c + gD * d;
          const ne = gA * e + gC * f + gE;
          const nf = gB * e + gD * f + gF;
          gA = na; gB = nb; gC = nc; gD = nd; gE = ne; gF = nf;
          origTransform(a, b, c, d, e, f);
        };
        wrapper.fillRect = (x: number, y: number, w: number, h: number) => {
          owner.revision++;
          syncDeviceMatrix();
          if (activePattern) {
            activePattern.fill(target, x, y, w, h, (cw, ch) => new OffscreenCanvas(cw, ch));
            return;
          }
          target.fillRect(x, y, w, h);
        };
        wrapper.clearRect = (x: number, y: number, w: number, h: number) => {
          owner.revision++;
          syncDeviceMatrix();
          if (x <= 0 && y <= 0 && w >= owner._w && h >= owner._h) {
            const prevFill = target.fillStyle;
            const prevAlpha = target.globalAlpha;
            const prevOp = target.globalCompositeOperation;
            target.globalAlpha = 1;
            target.globalCompositeOperation = 'source-over';
            target.fillStyle = '#000000';
            target.fillRect(x, y, w, h);
            target.fillStyle = prevFill;
            target.globalAlpha = prevAlpha;
            target.globalCompositeOperation = prevOp;
            return;
          }
          target.clearRect(x, y, w, h);
        };
        wrapper.drawImage = (img: any, ...args: any[]) => {
          owner.revision++;
          const src = img instanceof CanvasNode
            ? img.surface()
            : img instanceof VideoNode
              ? img.nativeVideo
              : img;
          if (!src) return;
          if (filterMode === 'auto' && displayMode !== 'pixel') {
            const isSharp = Boolean(img?.__drSharpTile || src?.__drSharpTile);
            if (isSharp !== lastAutoSharp) {
              lastAutoSharp = isSharp;
              applyFilterMode(target, logicalSmoothing, isSharp);
            }
          }
          if (gB === 0 && gC === 0 && gA > 0 && gD > 0) {
            const alen = args.length;
            if (alen >= 8) {
              const sx = args[0], sy = args[1], sw = args[2], sh = args[3];
              const dx = args[4], dy = args[5], dw = args[6], dh = args[7];
              const gx0 = gE + dx * gA;
              const gy0 = gF + dy * gD;
              const gx1 = gE + (dx + dw) * gA;
              const gy1 = gF + (dy + dh) * gD;
              const rx0 = Math.round(lastViewport.x + gx0 * vpSx);
              const ry0 = Math.round(lastViewport.y + gy0 * vpSy);
              const rx1 = Math.round(lastViewport.x + gx1 * vpSx);
              const ry1 = Math.round(lastViewport.y + gy1 * vpSy);
              const rw = rx1 - rx0;
              const rh = ry1 - ry0;
              if (rw <= 0 || rh <= 0) return;
              if (!deviceIsIdentity) {
                origSetTransform(1, 0, 0, 1, 0, 0);
                deviceIsIdentity = true;
                deviceMatrixDirty = true;
              }
              return target.drawImage(src, sx, sy, sw, sh, rx0, ry0, rw, rh);
            } else if (alen === 4 || alen === 2) {
              const dx = args[0], dy = args[1];
              const dw = alen === 4 ? args[2] : (src.width || img.width || 0);
              const dh = alen === 4 ? args[3] : (src.height || img.height || 0);
              if (dw > 0 && dh > 0) {
                const gx0 = gE + dx * gA;
                const gy0 = gF + dy * gD;
                const gx1 = gE + (dx + dw) * gA;
                const gy1 = gF + (dy + dh) * gD;
                const rx0 = Math.round(lastViewport.x + gx0 * vpSx);
                const ry0 = Math.round(lastViewport.y + gy0 * vpSy);
                const rx1 = Math.round(lastViewport.x + gx1 * vpSx);
                const ry1 = Math.round(lastViewport.y + gy1 * vpSy);
                const rw = rx1 - rx0;
                const rh = ry1 - ry0;
                if (rw <= 0 || rh <= 0) return;
                if (!deviceIsIdentity) {
                  origSetTransform(1, 0, 0, 1, 0, 0);
                  deviceIsIdentity = true;
                  deviceMatrixDirty = true;
                }
                return target.drawImage(src, rx0, ry0, rw, rh);
              }
            }
          }
          syncDeviceMatrix();
          return target.drawImage(src, ...args);
        };

        const ctmPathKeys = [
          'rect', 'clip', 'moveTo', 'lineTo', 'quadraticCurveTo', 'bezierCurveTo',
          'arc', 'arcTo', 'ellipse',
        ];
        for (const key of ctmPathKeys) {
          const fn = target[key];
          if (typeof fn === 'function') {
            wrapper[key] = (...args: any[]) => {
              syncDeviceMatrix();
              return fn.apply(target, args);
            };
          }
        }
        const directDrawKeys = ['strokeRect', 'putImageData', 'stroke'];
        for (const key of directDrawKeys) {
          const fn = target[key];
          if (typeof fn === 'function') {
            wrapper[key] = (...args: any[]) => {
              owner.revision++;
              syncDeviceMatrix();
              return fn.apply(target, args);
            };
          }
        }
        wrapper.fillText = (text: any, x: number, y: number, maxWidth?: number) => {
          owner.revision++;
          syncDeviceMatrix();
          return maxWidth === undefined ? target.fillText(text, x, y) : target.fillText(text, x, y, maxWidth);
        };
        wrapper.strokeText = (text: any, x: number, y: number, maxWidth?: number) => {
          owner.revision++;
          syncDeviceMatrix();
          return maxWidth === undefined ? target.strokeText(text, x, y) : target.strokeText(text, x, y, maxWidth);
        };
        wrapper.fill = (...args: any[]) => {
          owner.revision++;
          syncDeviceMatrix();
          if (activePattern) {
            target.save();
            target.clip();
            target.drawImage(activePattern.source, 0, 0);
            target.restore();
            return;
          }
          return target.fill(...args);
        };
      } else {
        const drawKeys = ['clearRect', 'strokeRect', 'putImageData', 'stroke'];
        for (const key of drawKeys) {
          const fn = target[key];
          if (typeof fn === 'function') {
            wrapper[key] = (...args: any[]) => {
              owner.revision++;
              return fn.apply(target, args);
            };
          }
        }
        wrapper.fill = (...args: any[]) => {
          owner.revision++;
          if (activePattern) {
            target.save();
            target.clip();
            target.drawImage(activePattern.source, 0, 0);
            target.restore();
            return;
          }
          return target.fill(...args);
        };
      }

      this._ctx = wrapper;
      return wrapper;
    }

    // Save pictures of some plugins. The screen itself (WebGL or direct) can't be read this way.
    toDataURL(type?: string, quality?: number): string {
      if (this.direct) return '';
      if (this._w <= 0 || this._h <= 0) return 'data:,';
      const surface = this.surface();
      if (typeof surface?.toDataURL !== 'function') return '';
      try {
        return surface.toDataURL(type, typeof quality === 'number' ? quality : 0.92);
      } catch (e) {
        log(`[canvas] toDataURL failed: ${String(e)}`);
        return '';
      }
    }
    captureStream(): any {
      return {
        getTracks: () => [],
        getVideoTracks: () => [],
        getAudioTracks: () => [],
        addTrack() {},
        removeTrack() {},
      };
    }
  }

  class LocalXHR extends EventTarget {
    readyState = 0;
    status = 0;
    statusText = '';
    responseType = '';
    response: any = null;
    responseText = '';
    responseURL = '';
    onload: ((e: Event) => void) | null = null;
    onerror: ((e: Event) => void) | null = null;
    onreadystatechange: ((e: Event) => void) | null = null;
    onprogress: ((e: Event) => void) | null = null;

    private _url = '';
    private _sync = false;

    open(_method: string, url: string, async?: boolean) {
      this._url = String(url ?? '');
      this._sync = async === false; // `open(m, url, false)`: send() answers before it returns
      this.responseURL = this._url;
      this.readyState = 1;
    }

    setRequestHeader() {}
    overrideMimeType() {}
    abort() {}
    private _contentType(): string {
      const clean = this._url.split(/[?#]/, 1)[0].toLowerCase();
      if (clean.endsWith('.png') || clean.endsWith('.rpgmvp') || clean.endsWith('.png_')) return 'image/png';
      if (clean.endsWith('.jpg') || clean.endsWith('.jpeg')) return 'image/jpeg';
      if (clean.endsWith('.webp')) return 'image/webp';
      if (clean.endsWith('.gif')) return 'image/gif';
      if (clean.endsWith('.json')) return 'application/json';
      if (clean.endsWith('.xml') || clean.endsWith('.svg')) return 'application/xml';
      if (clean.endsWith('.txt') || clean.endsWith('.csv')) return 'text/plain';
      if (clean.endsWith('.js')) return 'application/javascript';
      if (clean.endsWith('.ogg') || clean.endsWith('.rpgmvo') || clean.endsWith('.ogg_')) return 'audio/ogg';
      if (clean.endsWith('.m4a') || clean.endsWith('.rpgmvm') || clean.endsWith('.m4a_')) return 'audio/mp4';
      if (clean.endsWith('.wav')) return 'audio/wav';
      if (clean.endsWith('.mp3')) return 'audio/mpeg';
      return 'application/octet-stream';
    }
    getResponseHeader(name?: string) {
      if (this.status !== 200) return null;
      if (String(name ?? '').toLowerCase() === 'content-type') return this._contentType();
      return null;
    }
    getAllResponseHeaders() {
      if (this.status !== 200) return '';
      return `content-type: ${this._contentType()}\r\n`;
    }

    private _fire(type: string) {
      const ev = new Event(type);
      const prop = (this as any)[`on${type}`];
      if (typeof prop === 'function') {
        try { prop.call(this, ev); } catch (e) { log(`[xhr] on${type} (${this._url}): ${String(e)}`); }
      }
      this.dispatchEvent(ev);
    }

    send() {
      const url = this._url;
      if (this._sync) {
        let bytes: ArrayBuffer | null = null;
        try {
          bytes = assets.readSync(url);
        } catch { /* missing */ }
        this._finish(url, bytes);
        return;
      }
      void (async () => {
        let bytes: ArrayBuffer | null = null;
        try {
          bytes = await assets.read(url);
        } catch { /* missing */ }
        this._finish(url, bytes);
      })();
    }

    private _finish(url: string, bytes: ArrayBuffer | null) {
        try {
          if (!bytes) {
            this.status = 404;
            this.statusText = 'Not Found';
            this.readyState = 4;
            this._fire('readystatechange');
            this._fire('onerror' in this ? 'error' : 'error');
            return;
          }
          // Text this large is not a game file (decoding one ran V8 out of memory and closed the game), except for
          // data files: CommonEvents.json has 32-54 MiB in some games, and takes only about as much once read
          const textual = this.responseType !== 'arraybuffer' && this.responseType !== 'blob';
          const maxText = /\.json$/i.test(url.split(/[?#]/, 1)[0]) ? 160 : 16;
          if (textual && bytes.byteLength > maxText * 1024 * 1024) {
            log(`[xhr] ${url}: ${(bytes.byteLength / 1048576).toFixed(0)} MiB asked for as text; not loaded`);
            this.status = 404;
            this.statusText = 'Not Found';
            this.readyState = 4;
            this._fire('readystatechange');
            this._fire('error');
            return;
          }
          this.status = 200;
          this.statusText = 'OK';
          if (this.responseType === 'arraybuffer') {
            this.response = bytes;
          } else if (this.responseType === 'blob') {
            this.response = new Blob([bytes], { type: this._contentType() });
          } else if (this.responseType === 'json') {
            const text = new TextDecoder().decode(bytes);
            this.responseText = text;
            this.response = JSON.parse(text);
          } else {
            const text = new TextDecoder().decode(bytes);
            this.responseText = text;
            this.response = text;
          }
          this.readyState = 4;
          this._fire('readystatechange');
          this._fire('load');
        } catch (err) {
          if (!seenFailedXhr.has(url) && seenFailedXhr.size < 40) {
            seenFailedXhr.add(url);
            log(`[xhr] FAILED ${url}: ${String(err)}`);
          }
          this.status = 0;
          this.readyState = 4;
          this._fire('readystatechange');
          this._fire('error');
        }
    }
  }

  const head = new DomNode('HEAD');
  const body = new DomNode('BODY');
  const htmlEl = new DomNode('HTML');
  const withItem = <T>(arr: T[]): T[] => {
    (arr as any).item = (i: number) => arr[i] ?? null;
    return arr;
  };

  const document: any = new (class extends EventTarget {
    readyState = 'complete';
    title = options?.gameTitle || 'RPG Maker MV';
    currentScript: ScriptNode | null = null;
    head = head;
    body = body;
    documentElement = htmlEl;
    /** Base of relative addresses, `new URL('css/x.css', document.baseURI)`; same as location.href. */
    baseURI = 'game:/index.html';
    URL = 'game:/index.html';
    styleSheets: any[] = [];
    cookie = '';
    hidden = false;
    visibilityState = 'visible';
    activeElement: any = body;
    fonts = {
      ready: Promise.resolve(),
      check: () => true,
      add(face: any) {
        declareFontFamily(face?.family);
        if (face?.__drStub) return; // placeholder of a font still loading: the real face is added when loaded
        try { (globalThis as any).fonts?.add?.(face); } catch { /* ignore */ }
      },
      delete() { return false; },
    };
    createElement(tag: string) {
      switch (tag.toLowerCase()) {
        case 'canvas': return new CanvasNode();
        case 'script': return new ScriptNode();
        case 'video':
        case 'audio': return new VideoNode(tag.toUpperCase());
        case 'style': {
          const st = new DomNode('STYLE') as any;
          st.sheet = {
            cssRules: [] as string[],
            insertRule(rule: string, idx = 0) {
              declareCssFontFaces(rule);
              this.cssRules.splice(Math.max(0, Math.min(this.cssRules.length, idx)), 0, String(rule ?? ''));
              return idx;
            },
            deleteRule() {},
          };
          return st;
        }
        default: return new DomNode(tag.toUpperCase());
      }
    }
    /** Mouse capture: nothing to release (MV3D calls this on every scene change). */
    exitPointerLock() {}
    pointerLockElement = null;
    /** Plugins that build HTML dialogs (alert boxes) with Range#createContextualFragment: an empty element. */
    createRange() {
      return {
        createContextualFragment: (html: string) => {
          const n = new DomNode('DIV');
          n.innerHTML = String(html ?? '');
          return n;
        },
        selectNode() {}, selectNodeContents() {}, setStart() {}, setEnd() {}, collapse() {}, detach() {},
        getBoundingClientRect: () => ({ x: 0, y: 0, left: 0, top: 0, right: 0, bottom: 0, width: 0, height: 0 }),
      };
    }
    getElementById(id: string) {
      return [...head.getElementsByTagName('*'), ...body.getElementsByTagName('*')]
        .find((n) => n.id === id) || null;
    }
    getElementsByTagName(name: string) {
      const upper = String(name || '').toUpperCase();
      const out: DomNode[] = [];
      if (upper === '*' || upper === 'HTML') out.push(htmlEl);
      out.push(...htmlEl.getElementsByTagName(name));
      return withItem(out);
    }
    createTextNode(text: string) {
      const n = new DomNode('#text');
      n.textContent = text;
      return n;
    }
    createDocumentFragment() {
      return new DomNode('#document-fragment');
    }
    createEvent(_iface?: string) {
      const ev: any = new Event('__uninitialized__');
      const applyInit = (type: string, bubbles = false, cancelable = false, detail: any = null) => {
        for (const [k, v] of [
          ['type', String(type ?? '')],
          ['bubbles', Boolean(bubbles)],
          ['cancelable', Boolean(cancelable)],
          ['detail', detail],
        ] as const) {
          try {
            Object.defineProperty(ev, k, { configurable: true, enumerable: true, writable: true, value: v });
          } catch {
            ev[k] = v;
          }
        }
      };
      ev.initEvent = (type: string, bubbles?: boolean, cancelable?: boolean) => {
        applyInit(type, bubbles, cancelable, null);
      };
      ev.initCustomEvent = (type: string, bubbles?: boolean, cancelable?: boolean, detail?: any) => {
        applyInit(type, bubbles, cancelable, detail);
      };
      ev.initUIEvent = (type: string, bubbles?: boolean, cancelable?: boolean, _view?: any, detail?: any) => {
        applyInit(type, bubbles, cancelable, detail);
      };
      ev.initMouseEvent = (type: string, bubbles?: boolean, cancelable?: boolean, _view?: any, detail?: any) => {
        applyInit(type, bubbles, cancelable, detail);
      };
      return ev;
    }
    getElementsByClassName() { return withItem([]); }
    getElementsByName() { return withItem([]); }
    querySelector(sel?: string) {
      const s = String(sel || '').trim();
      if (!s) return null;
      if (s.startsWith('#')) return this.getElementById(s.slice(1));
      const list = this.getElementsByTagName(s);
      return list[0] ?? htmlEl.querySelector(s);
    }
    querySelectorAll(sel?: string) {
      const s = String(sel || '').trim();
      if (!s) return withItem([]);
      if (s.startsWith('#')) {
        const el = this.getElementById(s.slice(1));
        return withItem(el ? [el] : []);
      }
      return this.getElementsByTagName(s);
    }
    hasFocus() { return true; }
  })();
  htmlEl.appendChild(head);
  htmlEl.appendChild(body);
  document.fonts.ready = Promise.resolve(document.fonts);

  // Resource fetch bridge for Image / Audio / plugins
  const resourceFetch: typeof fetch = async (input: RequestInfo | URL, init?: RequestInit) => {
    const url = typeof input === 'string' ? input : input instanceof URL ? input.href : input.url;
    if (/^(?:blob|data):/i.test(url)) return rawFetch(input, init);
    const bytes = await assets.read(url);
    if (!bytes) return new NativeResponse('Not Found', { status: 404 });
    return new NativeResponse(bytes, { status: 200 });
  };

  // Fix nx.js's built-in TextEncoder.prototype.encode: upstream nx.js allocates only `1.5 * len` bytes
  // and never grows the buffer, silently truncating any string with >50% non-ASCII code points (such as
  // RPG Maker MZ's `pako.deflate(..., { to: 'string' })` .rmmzsave save files!). Patching prototype.encode
  // in place also fixes nx.js's internal `Switch.writeFileSync` / `Switch.writeFile` encoder instance!
  const NativeTextEncoder = (globalThis as any).TextEncoder;
  if (NativeTextEncoder?.prototype && !NativeTextEncoder.prototype.__drFixedEncode) {
    NativeTextEncoder.prototype.__drFixedEncode = true;
    NativeTextEncoder.prototype.encode = function (input?: string): Uint8Array {
      return encodeUtf8Safe(input ? String(input) : '');
    };
  }

  // Lightweight Intl polyfill for V8 builds without ICU (`v8_enable_i18n_support=false`):
  // prevents ReferenceError: Intl is not defined in MZ/MV plugins (announcements, timestamps, sorting, CJK).
  if (typeof (globalThis as any).Intl === 'undefined') {
    const defaultLoc = typeof navigator !== 'undefined' && navigator.language ? navigator.language : 'en-US';
    const normLoc = (l?: any): string => (Array.isArray(l) ? String(l[0] || defaultLoc) : l ? String(l) : defaultLoc);
    class NumberFormatShim {
      private loc: string;
      private opts: any;
      constructor(locales?: any, options?: any) {
        this.loc = normLoc(locales);
        this.opts = options || {};
      }
      format(v: number): string {
        const n = Number(v);
        if (!Number.isFinite(n)) return String(n);
        const minF = typeof this.opts.minimumFractionDigits === 'number' ? this.opts.minimumFractionDigits : undefined;
        const maxF = typeof this.opts.maximumFractionDigits === 'number' ? this.opts.maximumFractionDigits : undefined;
        let s = maxF !== undefined ? n.toFixed(maxF) : (minF !== undefined ? n.toFixed(minF) : String(n));
        if (this.opts.useGrouping !== false) {
          const [intP, fracP] = s.split('.');
          const grouped = intP.replace(/\B(?=(\d{3})+(?!\d))/g, ',');
          s = fracP !== undefined ? `${grouped}.${fracP}` : grouped;
        }
        return s;
      }
      formatToParts(v: number): Array<{ type: string; value: string }> {
        return [{ type: 'integer', value: this.format(v) }];
      }
      resolvedOptions() { return { locale: this.loc, ...this.opts }; }
      static supportedLocalesOf(l: any) { return Array.isArray(l) ? l.slice() : l ? [String(l)] : []; }
    }
    class DateTimeFormatShim {
      private loc: string;
      private opts: any;
      constructor(locales?: any, options?: any) {
        this.loc = normLoc(locales);
        this.opts = options || {};
      }
      format(date?: Date | number): string {
        const d = date instanceof Date ? date : new Date(date ?? Date.now());
        if (Number.isNaN(d.getTime())) return 'Invalid Date';
        const pad = (x: number) => (x < 10 ? `0${x}` : String(x));
        const y = d.getFullYear(), m = pad(d.getMonth() + 1), day = pad(d.getDate());
        const hh = pad(d.getHours()), mm = pad(d.getMinutes()), ss = pad(d.getSeconds());
        const hasTime = this.opts.hour || this.opts.minute || this.opts.second || this.opts.timeStyle;
        const hasDate = this.opts.year || this.opts.month || this.opts.day || this.opts.dateStyle || !hasTime;
        if (hasDate && hasTime) return `${y}-${m}-${day} ${hh}:${mm}:${ss}`;
        if (hasTime) return `${hh}:${mm}:${ss}`;
        return `${y}-${m}-${day}`;
      }
      formatToParts(date?: Date | number): Array<{ type: string; value: string }> {
        return [{ type: 'literal', value: this.format(date) }];
      }
      resolvedOptions() { return { locale: this.loc, timeZone: 'UTC', ...this.opts }; }
      static supportedLocalesOf(l: any) { return Array.isArray(l) ? l.slice() : l ? [String(l)] : []; }
    }
    class CollatorShim {
      private loc: string;
      private opts: any;
      constructor(locales?: any, options?: any) {
        this.loc = normLoc(locales);
        this.opts = options || {};
      }
      compare(a: string, b: string): number {
        const sa = String(a), sb = String(b);
        return sa < sb ? -1 : sa > sb ? 1 : 0;
      }
      resolvedOptions() { return { locale: this.loc, ...this.opts }; }
      static supportedLocalesOf(l: any) { return Array.isArray(l) ? l.slice() : l ? [String(l)] : []; }
    }
    class PluralRulesShim {
      private loc: string;
      constructor(locales?: any) { this.loc = normLoc(locales); }
      select(n: number): string { return n === 1 ? 'one' : 'other'; }
      resolvedOptions() { return { locale: this.loc }; }
      static supportedLocalesOf(l: any) { return Array.isArray(l) ? l.slice() : l ? [String(l)] : []; }
    }
    class SegmenterShim {
      private loc: string;
      private opts: any;
      constructor(locales?: any, options?: any) {
        this.loc = normLoc(locales);
        this.opts = options || {};
      }
      segment(input: string) {
        const s = String(input ?? '');
        const items: Array<{ segment: string; index: number; input: string; isWordLike: boolean }> = [];
        let idx = 0;
        for (const ch of s) {
          items.push({ segment: ch, index: idx, input: s, isWordLike: /\S/.test(ch) });
          idx += ch.length;
        }
        return {
          [Symbol.iterator]: () => items[Symbol.iterator](),
          containing(i: number) { return items.find((x) => i >= x.index && i < x.index + x.segment.length); },
        };
      }
      resolvedOptions() { return { locale: this.loc, granularity: this.opts.granularity || 'grapheme' }; }
      static supportedLocalesOf(l: any) { return Array.isArray(l) ? l.slice() : l ? [String(l)] : []; }
    }
    (globalThis as any).Intl = {
      NumberFormat: NumberFormatShim,
      DateTimeFormat: DateTimeFormatShim,
      Collator: CollatorShim,
      PluralRules: PluralRulesShim,
      Segmenter: SegmenterShim,
      getCanonicalLocales(l: any) { return Array.isArray(l) ? l.map(String) : l ? [String(l)] : []; },
    };
  }

  // Multi-encoding & stack-safe TextDecoder wrapper:
  // 1. nx.js's built-in TextDecoder throws `TypeError: Only "utf-8" decoding is supported` on 'utf-16le',
  //    'latin1', or uppercase 'UTF-8' (breaking Live2D `enc_lv2d.js`, etc.).
  // 2. nx.js's UTF-8 `TextDecoder.prototype.decode` passes 65,535 arguments to `String.fromCharCode.apply`
  //    at once; replace it with 8192-unit chunking (`decodeUtf8Safe`) so large saves/JSONs never overflow stack.
  const NativeTextDecoder = (globalThis as any).TextDecoder;
  if (NativeTextDecoder && !NativeTextDecoder.__drWrapped) {
    if (NativeTextDecoder.prototype) {
      NativeTextDecoder.prototype.decode = function (input?: BufferSource): string {
        if (!input) return '';
        const bytes = input instanceof Uint8Array
          ? input
          : ArrayBuffer.isView(input)
            ? new Uint8Array(input.buffer, input.byteOffset, input.byteLength)
            : input instanceof ArrayBuffer
              ? new Uint8Array(input)
              : new Uint8Array(0);
        return decodeUtf8Safe(bytes, !this.ignoreBOM);
      };
    }
    const toUint8 = (input?: BufferSource): Uint8Array => {
      if (!input) return new Uint8Array(0);
      if (input instanceof Uint8Array) return input;
      if (ArrayBuffer.isView(input)) return new Uint8Array(input.buffer, input.byteOffset, input.byteLength);
      if (input instanceof ArrayBuffer) return new Uint8Array(input);
      return new Uint8Array(0);
    };
    const WrappedTextDecoder = function (this: any, label = 'utf-8', options?: { fatal?: boolean; ignoreBOM?: boolean }) {
      const norm = String(label ?? 'utf-8').trim().toLowerCase();
      if (norm === '' || norm === 'utf-8' || norm === 'utf8' || norm === 'unicode-1-1-utf-8') {
        return new NativeTextDecoder('utf-8', options);
      }
      const mode: 'utf16le' | 'utf16be' | 'latin1' | 'utf8' =
        norm === 'utf-16le' || norm === 'utf-16' || norm === 'utf16' || norm === 'ucs-2' || norm === 'ucs2'
          ? 'utf16le'
          : norm === 'utf-16be'
            ? 'utf16be'
            : norm === 'latin1' || norm === 'iso-8859-1' || norm === 'windows-1252' || norm === 'ascii' || norm === 'us-ascii'
              ? 'latin1'
              : 'utf8';
      const fallbackUtf8 = mode === 'utf8' ? new NativeTextDecoder('utf-8', options) : null;
      return {
        encoding: norm,
        fatal: Boolean(options?.fatal),
        ignoreBOM: Boolean(options?.ignoreBOM),
        decode(input?: BufferSource): string {
          if (fallbackUtf8) return fallbackUtf8.decode(input);
          const bytes = toUint8(input);
          if (bytes.length === 0) return '';
          if (mode === 'latin1') {
            let out = '';
            for (let i = 0; i < bytes.length; i += 8192) {
              const end = Math.min(bytes.length, i + 8192);
              const chunk: number[] = [];
              for (let j = i; j < end; j++) chunk.push(bytes[j]);
              out += String.fromCharCode.apply(null, chunk);
            }
            return out;
          }
          const isBe = mode === 'utf16be';
          let start = 0;
          if (!options?.ignoreBOM && bytes.length >= 2) {
            if (!isBe && bytes[0] === 0xff && bytes[1] === 0xfe) start = 2;
            else if (isBe && bytes[0] === 0xfe && bytes[1] === 0xff) start = 2;
          }
          let out = '';
          const codes: number[] = [];
          for (let i = start; i + 1 < bytes.length; i += 2) {
            codes.push(isBe ? ((bytes[i] << 8) | bytes[i + 1]) : (bytes[i] | (bytes[i + 1] << 8)));
            if (codes.length >= 4096) {
              out += String.fromCharCode.apply(null, codes);
              codes.length = 0;
            }
          }
          if (codes.length) out += String.fromCharCode.apply(null, codes);
          return out;
        },
      };
    } as any;
    WrappedTextDecoder.__drWrapped = true;
    WrappedTextDecoder.prototype = NativeTextDecoder.prototype;
    (globalThis as any).TextDecoder = WrappedTextDecoder;
  }

  // Wrap Image so async load/error events dispatch cleanly and empty src resets don't error
  const NativeImage = (globalThis as any).Image;
  if (NativeImage && !NativeImage.__drWrapped) {
    const WrappedImage = function (this: any) {
      const img = new NativeImage();
      const origDispatch = img.dispatchEvent.bind(img);
      img.dispatchEvent = (ev: Event) => {
        if (ev.type === 'load' || ev.type === 'error') {
          if (ev.type === 'load') {
            const g = globalThis as any;
            g.__drImageBytes = (g.__drImageBytes || 0) + (img.width || 0) * (img.height || 0) * 4;
          }
          if (ev.type === 'error') {
            const detail = (ev as any)?.message || (ev as any)?.error || '';
            log(`[image] error (${String(img.src || '')})${detail ? `: ${String(detail)}` : ''}`);
          }
          setTimeout(() => origDispatch(ev), 0);
          return true;
        }
        return origDispatch(ev);
      };
      const desc = Object.getOwnPropertyDescriptor(Object.getPrototypeOf(img), 'src');
      if (desc?.get && desc.set) {
        let isEmpty = false;
        Object.defineProperty(img, 'src', {
          configurable: true,
          get: () => (isEmpty ? '' : desc.get!.call(img)),
          set: (val: string) => {
            isEmpty = !val;
            if (!isEmpty) desc.set!.call(img, val);
          },
        });
      }
      return img;
    } as any;
    WrappedImage.__drWrapped = true;
    WrappedImage.prototype = NativeImage.prototype;
    (globalThis as any).Image = WrappedImage;
  }

  // Wrap FontFace so CSS `url(...)` sources (e.g. Coffin's Font.change `url(blob:...)` / `url(fonts/...)`)
  // and `face.load()` Promises work seamlessly on nx.js (whose native FontFace only accepts ArrayBuffer
  // and throws `Method not implemented` on `.load()`).
  const NativeFontFace = (globalThis as any).FontFace;
  if (NativeFontFace && !NativeFontFace.__drWrapped) {
    const WrappedFontFace = function (this: any, family: string, source: string | BufferSource, descriptors?: any) {
      declareFontFamily(family);
      if (typeof source !== 'string') {
        const face = new NativeFontFace(family, source, descriptors);
        if (typeof face.load !== 'function' || !face.__drLoadPatched) {
          face.__drLoadPatched = true;
          try {
            face.load = () => Promise.resolve(face);
          } catch { /* ignore */ }
        }
        return face;
      }
      const urlMatch = /^\s*url\(\s*(?:"([^"]+)"|'([^']+)'|([^)]+))\s*\)/i.exec(source);
      const rawUrl = (urlMatch?.[1] ?? urlMatch?.[2] ?? urlMatch?.[3] ?? source).trim();
      let loadedPromise: Promise<any> | null = null;
      const wrapper: any = {
        family,
        status: 'unloaded',
        style: descriptors?.style ?? 'normal',
        weight: descriptors?.weight ?? 'normal',
        stretch: descriptors?.stretch ?? 'normal',
        display: descriptors?.display ?? 'auto',
        load() {
          if (!loadedPromise) {
            wrapper.status = 'loading';
            loadedPromise = (async () => {
              const res = await resourceFetch(rawUrl);
              if (!res.ok) throw new Error(`Failed to fetch font: ${rawUrl} (${res.status})`);
              const buf = await res.arrayBuffer();
              const nativeFace = new NativeFontFace(family, buf, descriptors);
              try { nativeFace.load = () => Promise.resolve(nativeFace); } catch { /* ignore */ }
              wrapper.status = 'loaded';
              return nativeFace;
            })();
          }
          return loadedPromise;
        },
      };
      Object.defineProperty(wrapper, 'loaded', {
        configurable: true,
        get: () => wrapper.load(),
      });
      return wrapper;
    } as any;
    WrappedFontFace.__drWrapped = true;
    WrappedFontFace.prototype = NativeFontFace.prototype;
    (globalThis as any).FontFace = WrappedFontFace;
  }

  // Provide standard browser Base64 helpers (`atob` / `btoa`) if absent in nx.js (required by Coffin's DRM check).
  const B64_CHARS = 'ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789+/';
  if (typeof (globalThis as any).atob !== 'function') {
    (globalThis as any).atob = (input: string): string => {
      const clean = String(input ?? '').replace(/[\t\n\f\r ]+/g, '');
      let out = '';
      for (let i = 0; i < clean.length; i += 4) {
        const a = B64_CHARS.indexOf(clean[i]);
        const b = B64_CHARS.indexOf(clean[i + 1] ?? '=');
        const cCh = clean[i + 2] ?? '=';
        const dCh = clean[i + 3] ?? '=';
        const c = cCh === '=' ? -1 : B64_CHARS.indexOf(cCh);
        const d = dCh === '=' ? -1 : B64_CHARS.indexOf(dCh);
        if (a < 0 || b < 0) break;
        out += String.fromCharCode(((a << 2) | (b >> 4)) & 0xff);
        if (c >= 0) out += String.fromCharCode((((b & 15) << 4) | (c >> 2)) & 0xff);
        if (d >= 0) out += String.fromCharCode((((c & 3) << 6) | d) & 0xff);
      }
      return out;
    };
  }
  if (typeof (globalThis as any).btoa !== 'function') {
    (globalThis as any).btoa = (input: string): string => {
      const str = String(input ?? '');
      let out = '';
      for (let i = 0; i < str.length; i += 3) {
        const a = str.charCodeAt(i) & 0xff;
        const b = i + 1 < str.length ? (str.charCodeAt(i + 1) & 0xff) : -1;
        const c = i + 2 < str.length ? (str.charCodeAt(i + 2) & 0xff) : -1;
        out += B64_CHARS[a >> 2];
        out += B64_CHARS[((a & 3) << 4) | (b >= 0 ? b >> 4 : 0)];
        out += b < 0 ? '=' : B64_CHARS[((b & 15) << 2) | (c >= 0 ? c >> 6 : 0)];
        out += c < 0 ? '=' : B64_CHARS[c & 63];
      }
      return out;
    };
  }

  const g = globalThis as any;
  // `img.src = ""` clears an image in a browser. nx.js loaded "" as an address instead (the entry script) and
  // reported its error later, when the image already belonged to another picture (MV reuses images).
  const imageSrc = g.Image?.prototype ? Object.getOwnPropertyDescriptor(g.Image.prototype, 'src') : undefined;
  if (imageSrc?.set && !g.Image.prototype.__drEmptySrc) {
    Object.defineProperty(g.Image.prototype, 'src', {
      configurable: true,
      get: imageSrc.get,
      set(this: any, value: any) {
        if (value === '' || value == null) return;
        imageSrc.set!.call(this, value);
      },
    });
    g.Image.prototype.__drEmptySrc = true;
  }

  Object.assign(g, {
    window: g,
    self: g,
    name: '',
    document,
    XMLHttpRequest: LocalXHR,
    Node: DomNode,
    Element: DomNode,
    DocumentFragment: DomNode,
    HTMLElement: DomNode,
    HTMLCanvasElement: CanvasNode,
    HTMLImageElement: g.Image,
    HTMLVideoElement: VideoNode,
    HTMLScriptElement: ScriptNode,
    ...(enableWebGL && g.WebGL2RenderingContext && !g.WebGLRenderingContext
      ? { WebGLRenderingContext: g.WebGL2RenderingContext }
      : {}),
    fetch: resourceFetch,
    location: {
      href: 'game:/index.html',
      pathname: '/index.html',
      protocol: 'file:',
      search: '',
      hash: '',
      reload() {},
    },
    devicePixelRatio: 1,
  });
  // Shim unimplemented BaseAudioContext node factories when nx.js throws "Method not implemented."
  // (e.g. MZ audio limiter / channel-splitter panner / filter / convolver plugins).
  if (g.AudioNode?.prototype && typeof g.AudioNode.prototype.connect === 'function' && !g.AudioNode.prototype.__drConnectWrapped) {
    g.AudioNode.prototype.__drConnectWrapped = true;
    const origNodeConnect = g.AudioNode.prototype.connect;
    g.AudioNode.prototype.connect = function (this: any, dest: any, output?: number, input?: number) {
      if (this?.__drPassthroughAudio || dest?.__drPassthroughAudio) {
        return origNodeConnect.call(this, dest, 0, 0);
      }
      return origNodeConnect.apply(this, arguments);
    };
  }
  // Parameter of a Web Audio node nx.js does not have: keeps its value, connecting to it does nothing.
  const makeStubAudioParam = (initial = 0) => ({
    __drStubParam: true,
    value: initial,
    defaultValue: initial,
    minValue: -3.4028235e38,
    maxValue: 3.4028235e38,
    automationRate: 'a-rate',
    setValueAtTime(v: number) { this.value = Number(v); return this; },
    linearRampToValueAtTime(v: number) { this.value = Number(v); return this; },
    exponentialRampToValueAtTime(v: number) { this.value = Number(v); return this; },
    setTargetAtTime(v: number) { this.value = Number(v); return this; },
    setValueCurveAtTime(vals: ArrayLike<number>) {
      if (vals && vals.length > 0) this.value = Number(vals[vals.length - 1]);
      return this;
    },
    cancelScheduledValues() { return this; },
    cancelAndHoldAtTime() { return this; },
  });
  const AUDIO_FALLBACK_FACTORIES = [
    'createDynamicsCompressor',
    'createChannelSplitter',
    'createChannelMerger',
    'createWaveShaper',
    'createAnalyser',
    'createStereoPanner',
  ] as const;
  for (const Ctor of [g.BaseAudioContext, g.AudioContext]) {
    const proto = Ctor?.prototype;
    if (!proto || proto.__drAudioFactoriesShimmed) continue;
    proto.__drAudioFactoriesShimmed = true;
    for (const method of AUDIO_FALLBACK_FACTORIES) {
      const origFn = proto[method];
      if (typeof origFn !== 'function') continue;
      proto[method] = function (this: any) {
        try {
          return origFn.apply(this, arguments);
        } catch {
          const node = typeof this.createGain === 'function' ? this.createGain() : { connect() {}, disconnect() {} };
          node.__drPassthroughAudio = true;
          if (method === 'createDynamicsCompressor') {
            if (!node.threshold) node.threshold = makeStubAudioParam(-24);
            if (!node.knee) node.knee = makeStubAudioParam(30);
            if (!node.ratio) node.ratio = makeStubAudioParam(12);
            if (!node.attack) node.attack = makeStubAudioParam(0.003);
            if (!node.release) node.release = makeStubAudioParam(0.25);
            if (node.reduction === undefined) node.reduction = 0;
          } else if (method === 'createWaveShaper') {
            node.curve = null;
            node.oversample = 'none';
          } else if (method === 'createAnalyser') {
            node.fftSize = 2048;
            node.frequencyBinCount = 1024;
            node.minDecibels = -100;
            node.maxDecibels = -30;
            node.smoothingTimeConstant = 0.8;
            node.getByteFrequencyData = (a: Uint8Array) => a?.fill?.(0);
            node.getByteTimeDomainData = (a: Uint8Array) => a?.fill?.(128);
            node.getFloatFrequencyData = (a: Float32Array) => a?.fill?.(-100);
            node.getFloatTimeDomainData = (a: Float32Array) => a?.fill?.(0);
          } else if (method === 'createStereoPanner') {
            if (!node.pan) node.pan = makeStubAudioParam(0);
          }
          return node;
        }
      };
    }
  }

  // PIXI's bitmap-font loader tests every loaded resource with `data instanceof XMLDocument` (an error without it:
  // two games froze or stayed black when their first PIXI.Loader resource arrived). Nothing here is one.
  if (typeof g.XMLDocument !== 'function') {
    g.XMLDocument = class XMLDocument {};
  }

  if (typeof g.DOMParser !== 'function') {
    g.DOMParser = class DOMParser {
      parseFromString(str: string, _type?: string) {
        const body = new DomNode('body') as any;
        body.innerHTML = String(str ?? '');
        body.textContent = String(str ?? '').replace(/<[^>]*>/g, '');
        body.childNodes = [];
        return {
          body,
          documentElement: body,
          querySelector: () => null,
          querySelectorAll: () => [],
          getElementsByTagName: () => [],
        };
      }
    };
  }

  Object.defineProperty(g, 'innerWidth', {
    configurable: true,
    enumerable: true,
    get: () => gameCanvas?.width || 816,
  });
  Object.defineProperty(g, 'innerHeight', {
    configurable: true,
    enumerable: true,
    get: () => gameCanvas?.height || 624,
  });

  if (!g.navigator) g.navigator = {};
  if (!g.navigator.userAgent) {
    Object.defineProperty(g.navigator, 'userAgent', {
      configurable: true,
      value: 'Mozilla/5.0 (Nintendo Switch 2; kaiHEN) AppleWebKit/537.36 Chrome/120.0.0.0',
    });
  }
  if (!g.navigator.language) {
    try {
      Object.defineProperty(g.navigator, 'language', { configurable: true, value: 'en-US' });
    } catch { /* ignore */ }
  }
  if (!g.navigator.languages) {
    try {
      Object.defineProperty(g.navigator, 'languages', { configurable: true, get: () => [g.navigator.language] });
    } catch { /* ignore */ }
  }
  if (!g.navigator.plugins) {
    try {
      Object.defineProperty(g.navigator, 'plugins', {
        configurable: true,
        value: { length: 0, item: () => null, namedItem: () => null },
      });
    } catch {
      g.navigator.plugins = { length: 0, item: () => null, namedItem: () => null };
    }
  }
  for (const fn of ['moveBy', 'moveTo', 'resizeBy', 'resizeTo', 'focus', 'blur', 'close', 'scrollTo']) {
    if (typeof g[fn] !== 'function') g[fn] = () => {};
  }
  if (typeof g.addEventListener !== 'function' && typeof EventTarget !== 'undefined') {
    const winEvents = new EventTarget();
    g.addEventListener = winEvents.addEventListener.bind(winEvents);
    g.removeEventListener = winEvents.removeEventListener.bind(winEvents);
    g.dispatchEvent = winEvents.dispatchEvent.bind(winEvents);
  }
  if (typeof g.open !== 'function') {
    g.open = (url?: string) => {
      log(`[window.open] ignored external URL on Switch 2: ${String(url ?? '')}`);
      return {
        closed: true,
        opener: g,
        location: { href: String(url ?? '') },
        focus() {},
        blur() {},
        close() {},
      };
    };
  }
  if (typeof Event !== 'undefined' && Event.prototype && typeof (Event.prototype as any).initEvent !== 'function') {
    (Event.prototype as any).initEvent = function (type: string, bubbles = false, cancelable = false) {
      for (const [k, v] of [
        ['type', String(type ?? '')],
        ['bubbles', Boolean(bubbles)],
        ['cancelable', Boolean(cancelable)],
      ] as const) {
        try {
          Object.defineProperty(this, k, { configurable: true, enumerable: true, writable: true, value: v });
        } catch {
          (this as any)[k] = v;
        }
      }
    };
    (Event.prototype as any).initCustomEvent = function (type: string, bubbles = false, cancelable = false, detail: any = null) {
      (this as any).initEvent(type, bubbles, cancelable);
      try {
        Object.defineProperty(this, 'detail', { configurable: true, enumerable: true, writable: true, value: detail });
      } catch {
        (this as any).detail = detail;
      }
    };
  }
  for (const ruVar of ['VoiceMuteSwNo', 'VoiceVolVarNo', 'EnCountVarNo']) {
    if (g[ruVar] === undefined) {
      g[ruVar] = 0;
    }
  }
  if (typeof g.alert !== 'function') {
    g.alert = (msg?: any) => { log(`[alert] ${String(msg ?? '')}`); };
  }
  if (typeof g.confirm !== 'function') {
    g.confirm = (msg?: any) => { log(`[confirm] ${String(msg ?? '')}`); return true; };
  }
  if (typeof g.getComputedStyle !== 'function') {
    const NAMED_COLORS: Record<string, string> = {
      black: 'rgb(0, 0, 0)',
      white: 'rgb(255, 255, 255)',
      red: 'rgb(255, 0, 0)',
      green: 'rgb(0, 128, 0)',
      blue: 'rgb(0, 0, 255)',
      gray: 'rgb(128, 128, 128)',
      grey: 'rgb(128, 128, 128)',
      silver: 'rgb(192, 192, 192)',
      yellow: 'rgb(255, 255, 0)',
      cyan: 'rgb(0, 255, 255)',
      magenta: 'rgb(255, 0, 255)',
      orange: 'rgb(255, 165, 0)',
      purple: 'rgb(128, 0, 128)',
      transparent: 'rgba(0, 0, 0, 0)',
    };
    const parseCssColor = (raw: any): string => {
      const s = String(raw ?? '').trim().toLowerCase();
      if (!s) return 'rgb(255, 255, 255)';
      if (NAMED_COLORS[s]) return NAMED_COLORS[s];
      if (/^rgba?\(/.test(s)) return s;
      const hex6 = /^#([0-9a-f]{6})$/.exec(s);
      if (hex6) {
        const n = parseInt(hex6[1], 16);
        return `rgb(${(n >> 16) & 255}, ${(n >> 8) & 255}, ${n & 255})`;
      }
      const hex3 = /^#([0-9a-f]{3})$/.exec(s);
      if (hex3) {
        const h = hex3[1];
        return `rgb(${parseInt(h[0] + h[0], 16)}, ${parseInt(h[1] + h[1], 16)}, ${parseInt(h[2] + h[2], 16)})`;
      }
      return 'rgb(255, 255, 255)';
    };
    g.getComputedStyle = (el?: any) => {
      const st = el?.style ?? {};
      const color = parseCssColor(st.color);
      return {
        ...st,
        color,
        backgroundColor: parseCssColor(st.backgroundColor || 'transparent'),
        getPropertyValue(prop: string) {
          if (prop === 'color') return color;
          return String(st[prop] ?? '');
        },
      };
    };
  }

  // Shim MediaStream / MediaRecorder so PC screen-recorder plugins (e.g. MakeScreenMovie,
  // RecScene, custom ScreenRecorder wrappers) never crash SceneManager.initialize() on Switch 2.
  if (typeof g.MediaStream === 'undefined') {
    g.MediaStream = class MediaStream {
      getTracks() { return []; }
      getVideoTracks() { return []; }
      getAudioTracks() { return []; }
      addTrack() {}
      removeTrack() {}
    };
  }
  if (typeof g.MediaRecorder === 'undefined') {
    g.MediaRecorder = class MediaRecorder extends EventTarget {
      static isTypeSupported(mime?: string) {
        const m = String(mime ?? '').toLowerCase();
        return !m || m.includes('webm');
      }
      state = 'inactive';
      mimeType = 'video/webm';
      ondataavailable: ((ev: any) => void) | null = null;
      onstop: ((ev: any) => void) | null = null;
      onerror: ((ev: any) => void) | null = null;
      constructor(_stream?: any, opts?: { mimeType?: string }) {
        super();
        if (opts?.mimeType) this.mimeType = opts.mimeType;
      }
      start() { this.state = 'recording'; }
      stop() { this.state = 'inactive'; }
      pause() { this.state = 'paused'; }
      resume() { this.state = 'recording'; }
      requestData() {}
    };
  }

  // Safe in-memory Storage shim so MV plugins touching localStorage/sessionStorage never
  // trigger Horizon's system save profile selector or throw when undefined.
  const createMemStorage = () => {
    const map = new Map<string, string>();
    return {
      get length() { return map.size; },
      key(i: number) { return Array.from(map.keys())[i] ?? null; },
      getItem(k: string) { return map.has(String(k)) ? map.get(String(k))! : null; },
      setItem(k: string, v: string) { map.set(String(k), String(v)); },
      removeItem(k: string) { map.delete(String(k)); },
      clear() { map.clear(); },
    };
  };
  for (const key of ['localStorage', 'sessionStorage'] as const) {
    try {
      Object.defineProperty(g, key, {
        configurable: true,
        enumerable: true,
        writable: true,
        value: createMemStorage(),
      });
    } catch { /* ignore if non-configurable */ }
  }

  // Lightweight IndexedDB presence shim so RPG Maker MZ's SceneManager.checkBrowser()
  // (`Utils.canUseIndexedDB()`) and localforage pass cleanly (saves use local SD mode).
  if (typeof g.indexedDB === 'undefined') {
    const makeStubReq = () => {
      const req: any = {
        result: null,
        error: new Error('IndexedDB stub (Switch 2 uses local SD saves)'),
        onsuccess: null,
        onerror: null,
        onupgradeneeded: null,
      };
      setTimeout(() => { try { req.onerror?.({ target: req }); } catch { /* ignore */ } }, 0);
      return req;
    };
    g.indexedDB = {
      open: () => makeStubReq(),
      deleteDatabase: () => makeStubReq(),
    };
  }

  // Shim WebAudio PannerNode onto nx.js's native StereoPannerNode (RPG Maker MV's
  // WebAudio._createNodes calls context.createPanner() + setPosition(x, 0, z),
  // whereas nx.js implements createStereoPanner() and throws on createPanner()).
  const installAudioCompat = () => {
    const protos: any[] = [];
    if (g.BaseAudioContext?.prototype) protos.push(g.BaseAudioContext.prototype);
    if (g.AudioContext?.prototype && !protos.includes(g.AudioContext.prototype)) {
      protos.push(g.AudioContext.prototype);
    }
    const createPannerShim = function (this: any) {
      const node: any = typeof this.createStereoPanner === 'function'
        ? this.createStereoPanner()
        : this.createGain();
      node.panningModel = 'equalpower';
      node.distanceModel = 'inverse';
      node.refDistance = 1;
      node.maxDistance = 10000;
      node.rolloffFactor = 1;
      node.coneInnerAngle = 360;
      node.coneOuterAngle = 360;
      node.coneOuterGain = 0;
      node.setPosition = (x: number, _y = 0, _z = 0) => {
        const clamped = Math.max(-1, Math.min(1, Number(x) || 0));
        try {
          if (node.pan && typeof node.pan.value === 'number') {
            node.pan.value = clamped;
          }
        } catch { /* ignore */ }
      };
      node.setOrientation = () => {};
      node.setVelocity = () => {};
      return node;
    };
    for (const proto of protos) {
      try {
        Object.defineProperty(proto, 'createPanner', {
          configurable: true,
          writable: true,
          value: createPannerShim,
        });
      } catch {
        proto.createPanner = createPannerShim;
      }
      if (typeof proto.createMediaStreamDestination !== 'function') {
        const createMsdShim = function (this: any) {
          const gain = typeof this.createGain === 'function' ? this.createGain() : {};
          gain.stream = new g.MediaStream();
          return gain;
        };
        try {
          Object.defineProperty(proto, 'createMediaStreamDestination', {
            configurable: true,
            writable: true,
            value: createMsdShim,
          });
        } catch {
          proto.createMediaStreamDestination = createMsdShim;
        }
      }

      // Passthrough shims for Web Audio nodes not yet implemented in nx.js
      // (prevents unhandled rejections in plugins like Shiroin_UnderwaterBgm.js).
      const defAudioMethod = (name: string, fn: any) => {
        try {
          Object.defineProperty(proto, name, { configurable: true, writable: true, value: fn });
        } catch {
          proto[name] = fn;
        }
      };
      defAudioMethod('createBiquadFilter', function (this: any) {
        const node = typeof this.createGain === 'function' ? this.createGain() : { connect(d: any) { return d; }, disconnect() {} };
        node.type = 'lowpass';
        node.frequency = makeStubAudioParam(350);
        node.Q = makeStubAudioParam(1);
        Object.defineProperty(node, 'gain', { configurable: true, writable: true, value: makeStubAudioParam(0) });
        node.detune = makeStubAudioParam(0);
        node.getFrequencyResponse = (_f: any, mag: Float32Array, phase: Float32Array) => {
          if (mag) mag.fill(1);
          if (phase) phase.fill(0);
        };
        return node;
      });
      defAudioMethod('createConvolver', function (this: any) {
        const node = typeof this.createGain === 'function' ? this.createGain() : { connect(d: any) { return d; }, disconnect() {} };
        node.buffer = null;
        node.normalize = true;
        return node;
      });
      defAudioMethod('createDelay', function (this: any) {
        const node = typeof this.createGain === 'function' ? this.createGain() : { connect(d: any) { return d; }, disconnect() {} };
        node.delayTime = makeStubAudioParam(0);
        return node;
      });
      defAudioMethod('createOscillator', function (this: any) {
        return {
          __drStubNode: true,
          type: 'sine',
          frequency: makeStubAudioParam(440),
          detune: makeStubAudioParam(0),
          onended: null,
          start() {},
          stop() {},
          setPeriodicWave() {},
          connect(dest: any) { return dest; },
          disconnect() {},
          addEventListener() {},
          removeEventListener() {},
        };
      });
    }
    // nx.js leaves AudioParam.prototype.cancelAndHoldAtTime unimplemented (throws 'Method not implemented.'),
    // which breaks plugins like Shiroin_UnderwaterBgm.js when opening menus. Polyfill via cancel + setValueAtTime.
    const AudioParamCtor = (globalThis as any).AudioParam;
    if (AudioParamCtor?.prototype) {
      try {
        Object.defineProperty(AudioParamCtor.prototype, 'cancelAndHoldAtTime', {
          configurable: true,
          writable: true,
          value: function (cancelTime: number) {
            const cur = this.value;
            if (typeof this.cancelScheduledValues === 'function') this.cancelScheduledValues(cancelTime);
            if (typeof this.setValueAtTime === 'function') this.setValueAtTime(cur, cancelTime);
            return this;
          },
        });
      } catch {
        // ignore
      }
    }
    // Guard AudioNode.prototype.connect / disconnect when targeting a stub AudioParam or stub node.
    const AudioNodeProto = g.AudioNode?.prototype;
    if (AudioNodeProto && !AudioNodeProto.__drStubConnectGuarded) {
      AudioNodeProto.__drStubConnectGuarded = true;
      const origConnect = AudioNodeProto.connect;
      if (typeof origConnect === 'function') {
        AudioNodeProto.connect = function (dest: any, ...rest: any[]) {
          if (!dest || dest.__drStubParam || dest.__drStubNode) return dest;
          return origConnect.call(this, dest, ...rest);
        };
      }
      const origDisconnect = AudioNodeProto.disconnect;
      if (typeof origDisconnect === 'function') {
        AudioNodeProto.disconnect = function (...args: any[]) {
          if (args[0] && (args[0].__drStubParam || args[0].__drStubNode)) return;
          try { return origDisconnect.apply(this, args); } catch { /* ignore */ }
        };
      }
    }
  };
  installAudioCompat();

  return {
    loadScript(path: string) { return enqueueScript(path); },
    async settled() {
      let guard = 0;
      while (pendingCount > 0 && guard++ < 500) {
        await scriptChain;
        await new Promise((r) => setTimeout(r, 0));
      }
    },
    setDisplayMode(mode: DisplayMode) {
      if (displayMode !== mode) {
        displayMode = mode;
        viewportDirty = true;
        letterboxDirty = true;
        webglCtx?.__drSyncViewport?.();
      }
    },
    getDisplayMode() { return displayMode; },
    setFilterMode(mode: FilterMode) {
      filterMode = mode;
      webglFilterRefresh?.();
    },
    getFilterMode() { return filterMode; },
    getViewport() { return refreshViewport(); },
    getScreenContext() { return screenCtx; },
    getWebGLContext() { return webglCtx; },
    ensureWebGLContext() { return getOrCreateWebGL2(); },
    getGameCanvas() { return gameCanvas; },
    isDirectGpu() { return Boolean(gameCanvas?.direct || webglCtx); },
    markLetterboxDirty() { letterboxDirty = true; },
    forceStopVideos() {
      for (const v of Array.from(activeVideos)) v.forceFinish();
    },
    getSkippedScripts() {
      return skippedScripts.slice();
    },
    beginFrame() {
      if (enableWebGL && webglCtx) {
        webglCtx.__drClearScreen?.();
        return;
      }
      if (!screenCtx || !gameCanvas?.direct) return;
      const vp = refreshViewport();
      clearLetterboxIfNeeded(vp);
      screenCtx.save();
      screenCtx.setTransform(1, 0, 0, 1, 0, 0);
      screenCtx.beginPath();
      screenCtx.rect(vp.x, vp.y, vp.w, vp.h);
      screenCtx.clip();
      applyFilterMode(screenCtx, displayMode !== 'pixel');
      screenCtx.setTransform(vpSx, 0, 0, vpSy, vp.x, vp.y);
      gameCanvas._resetDirectState?.();
      inDirectFrame = true;
    },
    endFrame(activeVideo?: any | null) {
      if (!screenCtx) return;
      if (inDirectFrame) {
        screenCtx.restore();
        inDirectFrame = false;
      }
      const vp = refreshViewport();
      if (!gameCanvas?.direct && gameCanvas) {
        clearLetterboxIfNeeded(vp);
        const prevSmooth = screenCtx.imageSmoothingEnabled;
        const prevQual = screenCtx.imageSmoothingQuality;
        applyFilterMode(screenCtx, displayMode !== 'pixel');
        screenCtx.drawImage(gameCanvas.surface(), 0, 0, gameCanvas.width, gameCanvas.height, vp.x, vp.y, vp.w, vp.h);
        screenCtx.imageSmoothingEnabled = prevSmooth;
        screenCtx.imageSmoothingQuality = prevQual;
      }
      // Composite full-screen Graphics.playVideo() stream if currently playing
      const vidNode = activeVideo instanceof VideoNode ? activeVideo : null;
      if (vidNode && vidNode.nativeVideo && !vidNode.paused && !vidNode.ended) {
        try {
          screenCtx.drawImage(vidNode.nativeVideo, vp.x, vp.y, vp.w, vp.h);
        } catch { /* ignore transient frame decode state */ }
      }
    },
    present(activeVideo?: any | null) {
      if (!screenCtx) return;
      const vp = refreshViewport();
      if (!gameCanvas?.direct && gameCanvas) {
        clearLetterboxIfNeeded(vp);
        const prevSmooth = screenCtx.imageSmoothingEnabled;
        const prevQual = screenCtx.imageSmoothingQuality;
        applyFilterMode(screenCtx, displayMode !== 'pixel');
        screenCtx.drawImage(gameCanvas.surface(), 0, 0, gameCanvas.width, gameCanvas.height, vp.x, vp.y, vp.w, vp.h);
        screenCtx.imageSmoothingEnabled = prevSmooth;
        screenCtx.imageSmoothingQuality = prevQual;
      }
      const vidNode = activeVideo instanceof VideoNode ? activeVideo : null;
      if (vidNode && vidNode.nativeVideo && !vidNode.paused && !vidNode.ended) {
        try {
          screenCtx.drawImage(vidNode.nativeVideo, vp.x, vp.y, vp.w, vp.h);
        } catch { /* ignore transient frame decode state */ }
      }
    },
  };
}
