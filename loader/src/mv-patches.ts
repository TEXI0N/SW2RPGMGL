/** MV: self-contained patches for single engine functions and plugins, installed by mv-compat.ts. */
import { log } from './log';
export const RETRY_RAW_PREFIX = '\u0000drraw:';
/** Minimum time between two colour-only re-tints of the same sprite (MV canvas mode). */
export const TINT_MIN_INTERVAL_MS = 45;

/**
 * Window_Base.drawTextEx draws text one character per Bitmap.drawText (outline + fill pass each), which
 * costs ~0.25 ms per character on the Switch: a battle help window refresh is 250+ calls (60-110 ms).
 * Runs of plain characters are drawn with one drawText instead, at the same start position, when:
 * - the window uses the shared Window_Base processNormalCharacter/processCharacter (no subclass override
 *   doing per-character work such as word wrapping) and processCharacter only special-cases \n \f \x1b;
 * - it is not a message window revealing text one character per frame (shown-at-once pages/lines are fine);
 * - every character in the run was drawn with the same font/colour state on one line, each starting
 *   where the previous one's advance ended, and the joined string measures the same as the sum of the
 *   single-character widths (no kerning), so glyph positions are unchanged.
 * Otherwise the characters are drawn one by one exactly as before.
 */
export function installBatchedTextRuns(runtime: any): boolean {
  const WB = runtime?.Window_Base?.prototype;
  if (!WB || WB.__drBatchedText || typeof WB.processNormalCharacter !== 'function') return false;
  const pcSrc = typeof WB.processCharacter === 'function' ? Function.prototype.toString.call(WB.processCharacter) : '';
  const cases = pcSrc.match(/\bcase\b/g) || [];
  // The source text of the switch cases: quote, backslash, letter, quote.
  if (cases.length !== 3 || !pcSrc.includes("'\\n'") || !pcSrc.includes("'\\f'") || !pcSrc.includes("'\\x1b'")) return false;
  WB.__drBatchedText = true;
  const orig = WB.processNormalCharacter;
  const sharedProcessCharacter = WB.processCharacter;
  const WindowMessage = runtime.Window_Message;
  const isSpecial = (c: string | undefined) => c === undefined || c === '\n' || c === '\f' || c === '\x1b';
  const wrapped = function (this: any, textState: any) {
    const contents = this.contents;
    if (
      this.processNormalCharacter !== wrapped || this.processCharacter !== sharedProcessCharacter ||
      // Message windows reveal one character per frame, unless the page/line is shown at once
      // (\> / skip / fast-forward): then all characters are drawn in the same frame anyway.
      (typeof WindowMessage === 'function' && this instanceof WindowMessage && !(this._showFast || this._lineShowFast)) ||
      !contents || typeof contents.drawText !== 'function' || !textState || typeof textState.text !== 'string' ||
      isSpecial(textState.text[textState.index + 1])
    ) {
      return orig.call(this, textState);
    }
    // Collect this character and the following plain ones, then draw them in as few calls as possible.
    type Piece = { c: string; x: number; y: number; mw: number; lh: number; align: any; key: string; adv: number };
    const pieces: Piece[] = [];
    const ownDrawText = Object.prototype.hasOwnProperty.call(contents, 'drawText') ? contents.drawText : undefined;
    const realDrawText = contents.drawText;
    let unusual = false;
    contents.drawText = function (this: any, text: any, x: number, y: number, mw: number, lh: number, align: any) {
      if (typeof text !== 'string' || (align !== undefined && align !== 'left')) {
        unusual = true;
        return realDrawText.apply(this, arguments as any);
      }
      pieces.push({
        c: text, x, y, mw, lh, align,
        key: `${this.fontFace}|${this.fontSize}|${this.fontItalic}|${this.fontBold}|${this.textColor}|${this.outlineColor}|${this.outlineWidth}|${this.paintOpacity}`,
        adv: 0,
      });
    };
    try {
      do {
        const x0 = textState.x;
        orig.call(this, textState);
        if (pieces.length) pieces[pieces.length - 1].adv = textState.x - x0;
      } while (!unusual && !isSpecial(textState.text[textState.index]) && pieces.length < 256);
    } finally {
      if (ownDrawText) contents.drawText = ownDrawText;
      else delete contents.drawText;
    }
    let i = 0;
    while (i < pieces.length) {
      let j = i + 1;
      let joined = pieces[i].c;
      let sum = pieces[i].adv;
      while (
        j < pieces.length && pieces[j].key === pieces[i].key && pieces[j].y === pieces[i].y &&
        pieces[j].lh === pieces[i].lh && Math.abs(pieces[j].x - (pieces[j - 1].x + pieces[j - 1].adv)) < 0.01
      ) {
        joined += pieces[j].c;
        sum += pieces[j].adv;
        j++;
      }
      const p = pieces[i];
      if (j - i > 1 && Math.abs(contents.measureTextWidth(joined) - sum) < 0.5) {
        contents.drawText(joined, p.x, p.y, sum + pieces[j - 1].mw, p.lh);
        i = j;
      } else {
        contents.drawText(p.c, p.x, p.y, p.mw, p.lh, p.align);
        i++;
      }
    }
  };
  WB.processNormalCharacter = wrapped;
  return true;
}

/** Re-tints sprites whose last colour change was deferred, once their interval has passed. */
export function flushPendingTints(runtime: any, now: number): void {
  const pending: Set<any> | undefined = runtime?.__drTintPending;
  if (!pending || pending.size === 0) return;
  runtime.__drTintFlushing = true;
  try {
    for (const sp of [...pending]) {
      if (!sp || sp._destroyed || !sp._bitmap) {
        pending.delete(sp);
        continue;
      }
      if (now - (sp._drTintAt || 0) >= TINT_MIN_INTERVAL_MS) {
        pending.delete(sp);
        try { sp._refresh(); } catch { /* ignore */ }
      }
    }
  } finally {
    runtime.__drTintFlushing = false;
  }
}

/** True for RPG Maker MV's stock `Sprite.prototype._executeTint` (8 full-rect canvas passes). */
export function isStockExecuteTint(fn: unknown): boolean {
  if (typeof fn !== 'function') return false;
  const src = Function.prototype.toString.call(fn).replace(/\s+/g, '');
  return src.length < 2400 &&
    src.includes("globalCompositeOperation='copy'") &&
    src.includes("globalCompositeOperation='saturation'") &&
    src.includes("globalCompositeOperation='difference'") &&
    src.includes("globalCompositeOperation='source-atop'") &&
    src.includes("globalCompositeOperation='destination-in'");
}

/**
 * MV's `_executeTint` with the passes that leave every pixel unchanged left out. On the Switch each
 * full-rect canvas pass costs several ms (13-78 ms per tint in Demons Roots), and stock MV always runs 8:
 * - saturation with gray 0 (fill alpha 0) is an exact no-op;
 * - difference(white) + lighter(0,0,0) + difference(white) is invert-twice on pixels the preceding
 *   'lighter' pass made opaque, so an exact no-op when the tone has no negative channel;
 * - source-atop with blend alpha 0 is an exact no-op.
 * The copy, 'lighter' (it makes every pixel opaque, which the later passes and the final
 * destination-in depend on) and destination-in passes always run, as in MV.
 */
let nativeTintLogged = false;
export function executeTintSkippingNoOps(
  sprite: any, context: any, srcCanvas: any, x: number, y: number, w: number, h: number,
  graphics: any, utils: any,
): void {
  const tone = sprite._colorTone;
  const color = sprite._blendColor;
  const nativeTint = (globalThis as any).__drNative?.canvasTintRect;
  if (typeof nativeTint === 'function') {
    const srcSurf = typeof srcCanvas?.surface === 'function' ? srcCanvas.surface() : srcCanvas;
    const dstCanvas = context?.canvas;
    const dstSurf = typeof dstCanvas?.surface === 'function' ? dstCanvas.surface() : dstCanvas;
    if (srcSurf && dstSurf && nativeTint(
      srcSurf, dstSurf, x, y, w, h,
      Number(tone[0]) || 0, Number(tone[1]) || 0, Number(tone[2]) || 0, Number(tone[3]) || 0,
      Number(color[0]) || 0, Number(color[1]) || 0, Number(color[2]) || 0, Number(color[3]) || 0,
    )) {
      if (dstCanvas && typeof dstCanvas.revision === 'number') dstCanvas.revision++;
      if (!nativeTintLogged) {
        nativeTintLogged = true;
        log('[mv-tint] native single-pass canvasTintRect active');
      }
      return;
    }
  }
  const css = (r: number, g: number, b: number) =>
    (utils?.rgbToCssColor ? utils.rgbToCssColor(r, g, b) : `rgb(${r},${g},${b})`);
  context.globalCompositeOperation = 'copy';
  context.drawImage(srcCanvas, x, y, w, h, 0, 0, w, h);
  if (graphics?.canUseSaturationBlend?.()) {
    const gray = Math.max(0, tone[3]);
    if (gray > 0) {
      context.globalCompositeOperation = 'saturation';
      context.fillStyle = 'rgba(255,255,255,' + gray / 255 + ')';
      context.fillRect(0, 0, w, h);
    }
  }
  context.globalCompositeOperation = 'lighter';
  context.fillStyle = css(Math.max(0, tone[0]), Math.max(0, tone[1]), Math.max(0, tone[2]));
  context.fillRect(0, 0, w, h);
  if (graphics?.canUseDifferenceBlend?.()) {
    const r2 = Math.max(0, -tone[0]);
    const g2 = Math.max(0, -tone[1]);
    const b2 = Math.max(0, -tone[2]);
    if (r2 > 0 || g2 > 0 || b2 > 0) {
      context.globalCompositeOperation = 'difference';
      context.fillStyle = 'white';
      context.fillRect(0, 0, w, h);
      context.globalCompositeOperation = 'lighter';
      context.fillStyle = css(r2, g2, b2);
      context.fillRect(0, 0, w, h);
      context.globalCompositeOperation = 'difference';
      context.fillStyle = 'white';
      context.fillRect(0, 0, w, h);
    }
  }
  const a3 = Math.max(0, color[3]);
  if (a3 > 0) {
    context.globalCompositeOperation = 'source-atop';
    context.fillStyle = css(Math.max(0, color[0]), Math.max(0, color[1]), Math.max(0, color[2]));
    context.globalAlpha = a3 / 255;
    context.fillRect(0, 0, w, h);
  }
  context.globalCompositeOperation = 'destination-in';
  context.globalAlpha = 1;
  context.drawImage(srcCanvas, x, y, w, h, 0, 0, w, h);
}

/**
 * gameoverRevive.js counts game overs in a variable. When that is the same variable BB_WindowSelector3
 * uses to pick the window skin (Demons Roots: both use #99 "ウィンドウ変更"), every game over switches
 * all windows to another skin (1 -> 2 = the scene skin) until a story event resets it. Nothing else
 * reads the counter there, so keep the variable unchanged when the counter would bump it.
 */
export function installGameoverSkinVariableGuard(runtime: any): number {
  const PM = runtime?.PluginManager;
  const proto = runtime?.Scene_Gameover?.prototype;
  if (!PM?.parameters || !proto?.update || proto.__drSkinVarGuard) return 0;
  const counterId = Number(PM.parameters('gameoverRevive')?.gameoverCounter);
  const skinId = Number(PM.parameters('BB_WindowSelector3')?.['Variable ID']);
  if (!(counterId > 0) || counterId !== skinId) return 0;
  proto.__drSkinVarGuard = true;
  const origUpdate = proto.update;
  proto.update = function () {
    const vars = runtime.$gameVariables;
    const before = vars?.value?.(counterId);
    const res = origUpdate.apply(this, arguments);
    if (vars && typeof before === 'number' && vars.value(counterId) === before + 1) {
      vars._data[counterId] = before;
    }
    return res;
  };
  return counterId;
}

/**
 * RetryBattle (Triacontane) snapshots the whole save at every BattleManager.startBattle and compresses it
 * with LZString.compressToBase64. Without JIT that compression takes ~1.1 s on a 200 KB save (Demons
 * Roots), freezing the battle intro while its sound keeps playing. The snapshot only lives in memory, so
 * LZString is bypassed for it: inside saveGameForRetry compression returns the JSON with a marker prefix,
 * and decompression returns marked strings as-is. The plugin's own save/load logic (which differs per
 * game, e.g. Nightmare Knight restores $gameMap) runs unchanged. Returns true when installed.
 */
export function installFastRetrySnapshot(runtime: any): boolean {
  const DM = runtime?.DataManager;
  const LZ = runtime?.LZString;
  if (!DM || !LZ || DM.__drFastRetry) return false;
  const save = DM.saveGameForRetry;
  if (typeof save !== 'function' || typeof LZ.compressToBase64 !== 'function' ||
      typeof LZ.decompressFromBase64 !== 'function') {
    return false;
  }
  if (!/LZString\.compressToBase64/.test(Function.prototype.toString.call(save))) return false;
  DM.__drFastRetry = true;
  const origCompress = LZ.compressToBase64;
  const origDecompress = LZ.decompressFromBase64;
  let inRetrySave = false;
  LZ.compressToBase64 = function (this: any, input: any) {
    if (inRetrySave && typeof input === 'string') return RETRY_RAW_PREFIX + input;
    return origCompress.apply(this, arguments);
  };
  LZ.decompressFromBase64 = function (this: any, input: any) {
    if (typeof input === 'string' && input.startsWith(RETRY_RAW_PREFIX)) return input.slice(RETRY_RAW_PREFIX.length);
    return origDecompress.apply(this, arguments);
  };
  DM.saveGameForRetry = function (this: any) {
    inRetrySave = true;
    try {
      return save.apply(this, arguments);
    } finally {
      inRetrySave = false;
    }
  };
  return true;
}

/**
 * FTKR_ExMessageWindow2 builds all its extra message windows (25 in Nightmare Knight, each with choice, number,
 * item, gold and name window: 158 windows, ~330 ms) on every map change, battle and return from a menu, and
 * updates them every frame. They are now built when their message is first used: in the same frame, before the
 * windows update, and at the same place in the drawing order.
 */
export function installLazyExMessageWindows(runtime: any): boolean {
  const EMW = runtime?.FTKR?.EMW;
  const SceneBase = runtime?.Scene_Base?.prototype;
  const Message = runtime?.Game_Message?.prototype;
  if (
    !EMW || EMW.__drLazyWindows || !SceneBase || !Message || typeof runtime.Window_MessageEx !== 'function' ||
    typeof SceneBase.updateChildren !== 'function' || typeof Message.windowMessageEx !== 'function' ||
    typeof Message.isBusyBase !== 'function' || typeof Message.isFinishDisp !== 'function' ||
    typeof Message.isTerminate !== 'function' || typeof Message.clear !== 'function'
  ) return false;
  const scenes = [runtime.Scene_Map, runtime.Scene_Battle]
    .map((s: any) => s?.prototype)
    .filter((p: any) => p && typeof p.createMessageExWindow === 'function' &&
      /new Window_MessageEx\(/.test(Function.prototype.toString.call(p.createMessageExWindow)));
  if (!scenes.length) return false;
  EMW.__drLazyWindows = true;

  // Never stored on game objects: scene -> where its extra windows belong, message -> id still to build
  interface Pending { layerAfter: any; sceneAfter: any; create: (id: number) => void; ids: Map<any, number> }
  const pendingOf = new WeakMap<object, Pending>();
  // id of the extra message window that a window belongs to
  const exId = new WeakMap<object, number>();
  const last = (arr: any[] | undefined) => (arr && arr.length ? arr[arr.length - 1] : null);

  // Put `added` behind `after` and behind the windows of smaller ids that follow it.
  const place = (parent: any, added: any[], after: any, id: number) => {
    for (const child of added) parent.removeChild(child);
    const anchor = after ? parent.children.indexOf(after) : -1;
    if (after && anchor < 0) { // gone: on top, like a normal addChild
      for (const child of added) parent.addChild(child);
      return;
    }
    let at = anchor + 1;
    while (at < parent.children.length) {
      const other = exId.get(parent.children[at]);
      if (other === undefined || other >= id) break;
      at++;
    }
    for (const child of added) parent.addChildAt(child, at++);
  };

  const build = (scene: any, message: any, id: number, p: Pending, late: boolean) => {
    p.ids.delete(message);
    let saved: any = null;
    const layer = scene._windowLayer;
    const oldLayer = new Set(layer.children);
    const oldScene = new Set(scene.children);
    if (late) {
      // Build it as at scene start: with an empty message (the choice list cannot be constructed while there
      // are choices) and without ending the message that is about to be shown.
      saved = { ...message };
      message.clear();
      message.terminate = message.firstText = () => {};
    }
    try {
      p.create.call(scene, id);
    } finally {
      if (late) {
        delete message.terminate;
        delete message.firstText;
        Object.assign(message, saved, { _window_MessageEx: message._window_MessageEx });
      }
    }
    const newLayer = layer.children.filter((c: any) => !oldLayer.has(c));
    const newScene = scene.children.filter((c: any) => !oldScene.has(c));
    for (const c of newLayer) exId.set(c, id);
    for (const c of newScene) exId.set(c, id);
    place(layer, newLayer, p.layerAfter, id);
    if (newScene.length) place(scene, newScene, p.sceneAfter, id); // name boxes
  };
  const inUse = (message: any) => message.isBusyBase() || message.isFinishDisp() || message.isTerminate();

  for (const proto of scenes) {
    const create = proto.createMessageExWindow;
    proto.createMessageExWindow = function (id: number) {
      const message = runtime.$gameMessageEx.window(id);
      let p = pendingOf.get(this);
      if (!p) {
        p = { layerAfter: last(this._windowLayer.children), sceneAfter: last(this.children), create, ids: new Map() };
        pendingOf.set(this, p);
      }
      if (inUse(message) || runtime.SceneManager?._scene !== this) {
        build(this, message, id, p, false);
        return;
      }
      this._messageExWindows[id] = null;
      message._window_MessageEx = null;
      if (EMW.scene?.startTerminate) message.terminate();
      else message.firstText();
      p.ids.set(message, id);
    };
    const createAll = proto.createMessageExWindowAll;
    if (typeof createAll === 'function') {
      proto.createMessageExWindowAll = function () {
        pendingOf.delete(this);
        return createAll.apply(this, arguments);
      };
    }
  }

  const updateChildren = SceneBase.updateChildren;
  SceneBase.updateChildren = function () {
    const p = pendingOf.get(this);
    if (p && p.ids.size) {
      let ready: any[] | null = null;
      for (const message of p.ids.keys()) if (inUse(message)) (ready ??= []).push(message);
      if (ready) for (const message of ready) build(this, message, p.ids.get(message)!, p, true);
    }
    return updateChildren.apply(this, arguments);
  };

  // The plugin closes a message through its window, possibly in the frame its text was set.
  const windowOf = Message.windowMessageEx;
  Message.windowMessageEx = function () {
    if (!this._window_MessageEx) {
      const scene = runtime.SceneManager?._scene;
      const p = scene && pendingOf.get(scene);
      const id = p?.ids.get(this);
      if (p && id !== undefined) build(scene, this, id, p, true);
    }
    return windowOf.apply(this, arguments);
  };
  log('[compat] FTKR_ExMessageWindow2: extra message windows are built when first used');
  return true;
}

/**
 * A browser's screen buffer has no alpha channel, the one here does. KhasUltraLighting's blend mode (ZERO, SRC_COLOR)
 * multiplies that alpha too, and PIXI v4's additive blending scales the background by it: dark boxes around attack
 * effects in Ruins Seeker.
 */
export function keepScreenAlpha(renderer: any, modes: any): void {
  const gl = renderer?.gl;
  const st = renderer?.state;
  const mode = modes?.KHAS_LIGHTING;
  if (!gl || !st || mode === undefined || typeof st.setBlendMode !== 'function' || st.__drKeepAlpha) return;
  const func = st.blendModes?.[mode];
  if (!func || func[0] !== gl.ZERO || func[1] !== gl.SRC_COLOR || typeof gl.blendFuncSeparate !== 'function') return;
  st.__drKeepAlpha = true;
  const orig = st.setBlendMode;
  st.setBlendMode = function (value: number) {
    const res = orig.apply(this, arguments);
    if (value === mode) gl.blendFuncSeparate(gl.ZERO, gl.SRC_COLOR, gl.ZERO, gl.ONE);
    return res;
  };
}

export function updateRendersItself(source: string): boolean {
  const main = source.indexOf('this.updateMain()');
  return main >= 0 && source.indexOf('this.renderScene()', main) > main;
}

/** Right after rpg_core.js: lets the compat layer replace ShaderTilemap.updateTransform even if a plugin wraps it. */
export function installTilemapTrampoline(runtime: any): void {
  const proto = runtime.ShaderTilemap?.prototype;
  if (!proto || runtime.__drTmTrampoline || !Object.prototype.hasOwnProperty.call(proto, 'updateTransform')) return;
  const tramp: any = { impl: proto.updateTransform, fn: null };
  tramp.fn = proto.updateTransform = function () {
    return tramp.impl.apply(this, arguments);
  };
  runtime.__drTmTrampoline = tramp;
}

/** MPP_MapLight's DarknessLayer (a closure class): replace its per-frame gradients. Returns true once. */
export function installFastMapLights(layer: any, doc: any): boolean {
  const proto = layer && Object.getPrototypeOf(layer);
  const orig = proto?._addNormalMapLidht;
  if (typeof orig !== 'function' || proto.__drFastLights || typeof doc?.createElement !== 'function') return false;
  const src = Function.prototype.toString.call(orig).replace(/\s+/g, '');
  if (
    !src.includes('createRadialGradient(dx,dy,0,dx,dy,dr)') || !src.includes("addColorStop(0,'rgba(%1,1)'") ||
    !src.includes("addColorStop(1,'rgba(%1,0)'") || !src.includes('bitmap.drawCircle(dx,dy,dr,grad)')
  ) return false;
  proto.__drFastLights = true;
  const R = 64;
  const images = new Map<string, any>();
  const image = (rgb: string): any => {
    let c = images.get(rgb);
    if (c === undefined) {
      c = doc.createElement('canvas');
      c.width = c.height = R * 2;
      const ctx = c.getContext?.('2d');
      if (ctx) {
        const g = ctx.createRadialGradient(R, R, 0, R, R, R);
        g.addColorStop(0, `rgba(${rgb},1)`);
        g.addColorStop(1, `rgba(${rgb},0)`);
        ctx.fillStyle = g;
        ctx.beginPath();
        ctx.arc(R, R, R, 0, Math.PI * 2, false);
        ctx.fill();
      } else c = null;
      images.set(rgb, c);
    }
    return c;
  };
  proto._addNormalMapLidht = function (x: number, y: number, rgb: string, r: number, alpha: number) {
    const bitmap = this.bitmap;
    const ctx = bitmap?.context;
    const tw = runtimeTileWidth(this);
    const img = ctx && tw > 0 ? image(rgb) : null;
    if (!img || typeof bitmap._setDirty !== 'function') return orig.apply(this, arguments);
    const dr = r * tw;
    const left = x * tw - dr;
    const top = y * tw - dr;
    if (left >= bitmap.width || top >= bitmap.height || left + dr * 2 <= 0 || top + dr * 2 <= 0) return;
    ctx.globalAlpha = alpha;
    ctx.drawImage(img, 0, 0, R * 2, R * 2, left, top, dr * 2, dr * 2);
    ctx.globalAlpha = 1;
    bitmap._setDirty();
  };
  return true;
}

/** Pixels per tile of a darkness layer: its bitmap is scaled up to the tile size. */
function runtimeTileWidth(layer: any): number {
  const size = (globalThis as any).$gameMap?.tileWidth?.() / layer.scale?.x;
  return Number.isFinite(size) ? Math.round(size * 1000) / 1000 : 0;
}

/**
 * Whether a Game_Interpreter.command355 (Script) may be replaced by the compiled version: MV's own code, YEP's
 * try/catch, NupuSetting's (Ruins Seeker: errors are ignored), or a wrapper that only logs and rethrows errors.
 */
export function scriptCommandKind(source: string): 'stock' | 'nupu' | null {
  let s = source.replace(/\/\*[^]*?\*\//g, '').replace(/\/\/[^\n]*/g, '').replace(/\s+/g, '').replace(/"/g, "'");
  const bug = "if(BugTaisaku1){if(script.match(/PIXI.BLEND_MODES.OVERLAY/)){script='';}}";
  const read = "varscript=this.currentCommand().parameters[0]+'\\n';";
  const more = "while(this.nextEventCode()===655){this._index++;script+=this.currentCommand().parameters[0]+'\\n';}";
  const body = /^(?:function\w*|command355)\(\)\{(.*)\}$/.exec(s)?.[1] ?? '';
  if (body === `${read}${more}eval(script);returntrue;`) return 'stock';
  if (body === `${read}${more}try{eval(script);}catch(e){Yanfly.Util.displayError(e,script,'SCRIPTCALLERROR');}returntrue;`) return 'stock';
  s = body.replace(bug, '');
  if (s === `try{${read}${more}eval(script);returntrue;}catch(e){returntrue;}`) return 'nupu';
  if (/^try\{return\w+\.apply\(this,arguments\);\}catch\(e\)\{(?:console\.\w+\([^;]*\);)*throwe;\}$/.test(body)) return 'stock';
  return null;
}

/** True for MV's stock `Scene_Map.prototype.encounterEffectSpeed` (`return 60;`), false for plugin overrides. */
export function isStockEncounterEffectSpeed(fn: unknown): boolean {
  if (typeof fn !== 'function') return false;
  const src = Function.prototype.toString.call(fn).replace(/\s+/g, '');
  return /^function\(\)\{return60;?\}$/.test(src);
}

/**
 * "Made with MV" splash plugins (Liquidize's MadeWithMv and its copies) call Scene_Splash#gotoTitleOrTest on
 * every frame while the splash fades out; each call runs DataManager.setupNewGame and SceneManager.goto, and
 * the scene only changes once the fade has ended. On PC a call costs a few ms; on the Switch setupNewGame can
 * take hundreds (CGMV's achievement and encyclopedia data: ~300 ms), so the splash crawled at 1-2 fps for
 * seconds. The repeats do the same thing again, so only the first call per splash scene runs.
 * Returns true when installed.
 */
export function installSplashOnce(runtime: Record<string, any>): boolean {
  const proto = runtime.Scene_Splash?.prototype;
  if (!proto || typeof proto.gotoTitleOrTest !== 'function' || proto.__drSplashOnce) return false;
  proto.__drSplashOnce = true;
  const orig = proto.gotoTitleOrTest;
  proto.gotoTitleOrTest = function (this: any, ...args: any[]) {
    if (this.__drWentOn && runtime.SceneManager?.isSceneChanging?.()) return undefined;
    this.__drWentOn = true;
    return orig.apply(this, args);
  };
  return true;
}

/**
 * KMS_Minimap redraws its walkable area on every player step: one Bitmap.fillRect per tile (~1000 calls, each
 * with save/fillStyle/restore, ~17 ms on the Switch). The rects of one redraw do not overlap, so they are
 * collected and filled as one path per colour. Returns true when installed.
 */
/**
 * Fast native `Bitmap.prototype.fillRect`: parses common CSS colors once (256-entry cache) and draws
 * via `__drNative.fillRectRgba` without `ctx.save()` / `ctx.restore()` or `color-rgba` regex overhead.
 */
const FAST_NAMED_COLORS: Record<string, readonly [number, number, number, number]> = {
  black: [0, 0, 0, 1],
  white: [255, 255, 255, 1],
  transparent: [0, 0, 0, 0],
  red: [255, 0, 0, 1],
  green: [0, 128, 0, 1],
  blue: [0, 0, 255, 1],
  yellow: [255, 255, 0, 1],
  gray: [128, 128, 128, 1],
  grey: [128, 128, 128, 1],
};
const fastCssColorCache = new Map<string, readonly [number, number, number, number] | null>();

export function parseFastCssColor(color: string): readonly [number, number, number, number] | null {
  const cached = fastCssColorCache.get(color);
  if (cached !== undefined) return cached;
  let res: readonly [number, number, number, number] | null = null;
  const s = color.trim();
  if (s.charCodeAt(0) === 35 /* '#' */) {
    const len = s.length;
    if (len === 7) {
      const v = parseInt(s.slice(1), 16);
      if (v === v && /^[0-9a-fA-F]{6}$/.test(s.slice(1))) {
        res = [(v >> 16) & 255, (v >> 8) & 255, v & 255, 1];
      }
    } else if (len === 4) {
      if (/^[0-9a-fA-F]{3}$/.test(s.slice(1))) {
        const r = parseInt(s[1], 16);
        const g = parseInt(s[2], 16);
        const b = parseInt(s[3], 16);
        res = [r * 17, g * 17, b * 17, 1];
      }
    } else if (len === 9) {
      if (/^[0-9a-fA-F]{8}$/.test(s.slice(1))) {
        const v = parseInt(s.slice(1, 7), 16);
        const a = parseInt(s.slice(7, 9), 16);
        res = [(v >> 16) & 255, (v >> 8) & 255, v & 255, a / 255];
      }
    }
  } else if (s.startsWith('rgba(') || s.startsWith('rgb(') || s.startsWith('RGBA(') || s.startsWith('RGB(')) {
    const open = s.indexOf('(');
    const close = s.lastIndexOf(')');
    if (open > 0 && close === s.length - 1) {
      const parts = s.slice(open + 1, close).split(',');
      if (parts.length === 3 || parts.length === 4) {
        const r = Number(parts[0]);
        const g = Number(parts[1]);
        const b = Number(parts[2]);
        const a = parts.length === 4 ? Number(parts[3]) : 1;
        if (Number.isFinite(r) && Number.isFinite(g) && Number.isFinite(b) && Number.isFinite(a)) {
          res = [
            r < 0 ? 0 : r > 255 ? 255 : r,
            g < 0 ? 0 : g > 255 ? 255 : g,
            b < 0 ? 0 : b > 255 ? 255 : b,
            a < 0 ? 0 : a > 1 ? 1 : a,
          ];
        }
      }
    }
  } else {
    const named = FAST_NAMED_COLORS[s.toLowerCase()];
    if (named) res = named;
  }
  if (fastCssColorCache.size >= 256) fastCssColorCache.clear();
  fastCssColorCache.set(color, res);
  return res;
}

export function installFastBitmapFillRect(runtime: Record<string, any>): boolean {
  const proto = runtime.Bitmap?.prototype;
  if (!proto || typeof proto.fillRect !== 'function' || proto.__drFastFillRect) return false;
  if (typeof (globalThis as any).__drNative?.fillRectRgba !== 'function') return false;
  proto.__drFastFillRect = true;
  const orig = proto.fillRect;
  proto.fillRect = function (this: any, x: number, y: number, width: number, height: number, color: any) {
    const ctx = this?._context;
    const fast = ctx?.__drFillRectRgba;
    if (fast && typeof color === 'string') {
      const rgba = parseFastCssColor(color);
      if (rgba) {
        fast(x, y, width, height, rgba[0], rgba[1], rgba[2], rgba[3]);
        if (typeof this._setDirty === 'function') this._setDirty();
        else if (typeof this._baseTexture?.update === 'function') this._baseTexture.update();
        return;
      }
    }
    return orig.call(this, x, y, width, height, color);
  };
  return true;
}

/**
 * TYA_SwitchControl "TYA_SelfSwitchAll false D" (used when resting) sets 1000 maps x 2500 events = 2.5 million
 * self switches one by one, with an eval each: 5.4 s on the Switch. Only the ones that are on can change,
 * so only those are turned off, through the same setValue and in the same order. "true" stays as it is.
 */
export function clearSelfSwitches(switches: any, maps: number, events: number, letter: any): boolean {
  const data = switches?._data;
  if (!data || typeof data !== 'object' || typeof switches.setValue !== 'function' || !/^[A-Z]$/.test(String(letter))) return false;
  const on: [number, number][] = [];
  for (const key of Object.keys(data)) {
    const m = /^([1-9]\d*),([1-9]\d*),([A-Z])$/.exec(key);
    if (m && m[3] === letter && Number(m[1]) <= maps && Number(m[2]) <= events) on.push([Number(m[1]), Number(m[2])]);
  }
  on.sort((a, b) => a[0] - b[0] || a[1] - b[1]);
  for (const [map, event] of on) switches.setValue([map, event, letter], false);
  if (!(clearSelfSwitches as any).logged) {
    (clearSelfSwitches as any).logged = true;
    log(`[compat] TYA_SelfSwitchAll: only the self switches that are on are turned off (${on.length})`);
  }
  return true;
}

export function patchSelfSwitchAll(source: string): string {
  return source.replace(
    /for \(var mi = 1; mi <= (\d+); mi\+\+\) \{\s*for \(var ei = 1; ei <= (\d+); ei\+\+\) \{\s*\$gameSelfSwitches\.setValue\(\[mi, ei, args\[1\]\], eval\(args\[0\]\)\);\s*\}\s*\}/,
    (loop, maps, events) => {
      (globalThis as any).__drClearSelfSwitches = clearSelfSwitches;
      return `if (!(args[0] === 'false' && globalThis.__drClearSelfSwitches($gameSelfSwitches, ${maps}, ${events}, args[1]))) ${loop}`;
    },
  );
}

export function installBatchedMinimap(runtime: Record<string, any>): boolean {
  const proto = runtime.Sprite_Minimap?.prototype ?? runtime.__drMinimapProto;
  if (!proto || typeof proto.drawMapForeground !== 'function' || proto.__drBatchedMinimap) return false;
  proto.__drBatchedMinimap = true;
  const orig = proto.drawMapForeground;
  proto.drawMapForeground = function (this: any, bitmap: any) {
    const ctx = bitmap?._context;
    if (!ctx || typeof ctx.rect !== 'function' || typeof ctx.fill !== 'function'
      || Object.prototype.hasOwnProperty.call(bitmap, 'fillRect')) {
      return orig.call(this, bitmap);
    }
    const rects: any[] = [];
    bitmap.fillRect = (x: number, y: number, w: number, h: number, color: string) => { rects.push(x, y, w, h, color); };
    let res;
    try {
      res = orig.call(this, bitmap);
    } finally {
      delete bitmap.fillRect;
    }
    if (rects.length === 0) return res;
    const colors = new Set<string>();
    for (let i = 4; i < rects.length; i += 5) colors.add(rects[i]);
    ctx.save();
    for (const color of colors) {
      ctx.fillStyle = color;
      ctx.beginPath();
      for (let i = 0; i < rects.length; i += 5) {
        if (rects[i + 4] === color && rects[i + 2] > 0 && rects[i + 3] > 0) ctx.rect(rects[i], rects[i + 1], rects[i + 2], rects[i + 3]);
      }
      ctx.fill();
    }
    ctx.restore();
    if (typeof bitmap._setDirty === 'function') bitmap._setDirty();
    return res;
  };
  return true;
}
