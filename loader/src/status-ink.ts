/**
 * MV: SRD_BattleStatusCustomizer with "Active Updating" redraws the box of every actor in every tick: it compares its
 * list of state icons with a new list, and two arrays are never equal. Face, texts, gauges and icons, 4 times a tick.
 *
 * The drawing calls of a refresh are only noted down. The same calls as last time: nothing is drawn. Only the length
 * of a gauge changed (the ATB bar, in most ticks): only that gauge is painted. Anything else: all of it, as before.
 */
import { normalizedSource } from './stock-source';

type LogFn = (msg: string) => void;

/** Drawn anyway after this many ticks (a font that arrived late, ...). */
export const STATUS_REDRAW_EVERY = 60;

const NOTED = ['clear', 'clearRect', 'fillRect', 'gradientFillRect', 'drawText', 'blt'];
const OTHER = ['strokeRect', 'fillAll', 'drawCircle', 'resize', 'bltImage', 'getPixel', 'getAlphaPixel', 'adjustTone', 'rotateHue', 'blur'];
const STATE = ['fontFace', 'fontSize', 'fontItalic', 'textColor', 'outlineColor', 'outlineWidth', 'paintOpacity'];
const OPACITY = STATE.length - 1;
const REFRESH = 'function(){this.contents.clear();this._checkForRefresh=[];if(this._actor)this.drawItem();}';

interface Op { name: string; args: any[]; state: any[]; src: any }
interface Ink { last: Op[] | null; age: number }

const inks = new WeakMap<object, Ink>();
export const statusInkStats = { full: 0, partial: 0, skipped: 0, direct: 0 };

function sameList(a: any[], b: any[]): boolean {
  if (a.length !== b.length) return false;
  for (let i = 0; i < a.length; i++) if (!Object.is(a[i], b[i])) return false;
  return true;
}

/** The font only matters for texts. */
const sameState = (p: Op, q: Op): boolean =>
  q.name === 'drawText' ? sameList(p.state, q.state) : Object.is(p.state[OPACITY], q.state[OPACITY]);
const sameOp = (p: Op, q: Op): boolean =>
  p.name === q.name && Object.is(p.src, q.src) && sameList(p.args, q.args) && sameState(p, q);

/** Picture files do not change once loaded; anything else a plugin draws from may have (never the same). */
function sourceState(source: any): any {
  if (!source?._url && !source?.url) return {};
  return source.isReady?.() ? `ready ${source.width}x${source.height}` : 'loading';
}

interface Rect { x: number; y: number; r: number; b: number }
const rectOf = (x: number, y: number, w: number, h: number): Rect => ({ x, y, r: x + w, b: y + h });
const meet = (a: Rect, b: Rect) => a.x < b.r && b.x < a.r && a.y < b.b && b.y < a.b;
const inside = (a: Rect, b: Rect) => a.x >= b.x && a.y >= b.y && a.r <= b.r && a.b <= b.b;
const isFill = (op: Op) => op.name === 'fillRect' || op.name === 'gradientFillRect';
const fillRectOf = (op: Op) => rectOf(op.args[0], op.args[1], op.args[2], op.args[3]);
/** A gauge without a label: drawText('') or drawText(undefined) draws nothing. */
const isNoText = (op: Op) => op.name === 'drawText' && (op.args[0] === '' || op.args[0] === undefined);
const isOpaqueColor = (c: any) => typeof c === 'string' && /^#(?:[0-9a-f]{3}|[0-9a-f]{6})$/i.test(c);

/**
 * The calls that turn the picture of `last` into the one of `now` when only lengths of bars differ, else null.
 * A bar has a solid background: painting that and what lies on it gives the same pixels as drawing everything.
 */
export function gaugeOnly(last: Op[], now: Op[]): Op[] | null {
  if (last.length !== now.length) return null;
  const out: Op[] = [];
  const areas: Rect[] = [];
  let first = -1;
  for (let i = 0; i < now.length; i++) {
    const p = last[i], q = now[i];
    if (sameOp(p, q)) continue;
    if (p.name !== q.name || !isFill(q) || !sameState(p, q)) return null;
    const [a, b] = [p.args, q.args];
    if (a[0] !== b[0] || a[1] !== b[1] || a[3] !== b[3] || !sameList(a.slice(4), b.slice(4))) return null;
    if (![a[0], a[1], a[2], a[3], b[2]].every((n) => Number.isInteger(n)) || a[2] < 0 || b[2] < 0 || a[3] < 0) return null;
    const area = rectOf(a[0], a[1], Math.max(a[2], b[2]), a[3]);
    let back = -1;
    for (let j = i - 1; j >= 0 && back < 0; j--) {
      const o = now[j];
      if (o.name === 'fillRect' && o.args.slice(0, 4).every((n) => Number.isInteger(n)) && inside(area, fillRectOf(o))) back = j;
      else if (!isNoText(o)) { if (!isFill(o) || meet(area, fillRectOf(o))) return null; }
    }
    if (back < 0 || !isOpaqueColor(now[back].args[4]) || now[back].state[OPACITY] !== 255) return null;
    if (areas.some((r) => meet(r, area))) return null;
    areas.push(area);
    if (first < 0) first = i;
    out.push({ ...now[back], args: [area.x, area.y, area.r - area.x, area.b - area.y, now[back].args[4]] }, q);
  }
  if (first < 0) return out;
  // nothing drawn later may lie on a repainted bar
  for (let k = first; k < now.length; k++) {
    const o = now[k];
    if (out.includes(o)) continue;
    let r: Rect;
    if (o.name === 'drawText') {
      if (isNoText(o)) continue;
      const [, x, y, w, lh] = o.args;
      const size = Number(o.state[1]) || 0;
      if (![x, y, w, lh].every((n) => Number.isFinite(n))) return null;
      r = { x: x - 8, y: y + lh / 2 - size - 4, r: x + w + 8, b: y + lh / 2 + size + 4 };
    } else if (o.name === 'blt') {
      r = rectOf(o.args[5], o.args[6], o.args[7] || o.args[3], o.args[8] || o.args[4]);
    } else if (isFill(o)) r = fillRectOf(o);
    else return null;
    for (const a of areas) if (!(a.x >= r.r || r.x >= a.r || a.y >= r.b || r.y >= a.b)) return null;
  }
  return out;
}

/** Notes `names` of `bitmap` until the returned function is called. */
function override(bitmap: any, props: Record<string, PropertyDescriptor>): () => void {
  const before = Object.keys(props).map((k) => [k, Object.getOwnPropertyDescriptor(bitmap, k)] as const);
  for (const k of Object.keys(props)) Object.defineProperty(bitmap, k, { configurable: true, enumerable: false, ...props[k] });
  return () => {
    for (const [k, d] of before) {
      if (d) Object.defineProperty(bitmap, k, d);
      else delete bitmap[k];
    }
  };
}

const readState = (bitmap: any) => STATE.map((k) => bitmap[k]);
const writeState = (bitmap: any, s: any[]) => { for (let i = 0; i < STATE.length; i++) if (bitmap[STATE[i]] !== s[i]) bitmap[STATE[i]] = s[i]; };

/** Runs `draw`, which draws on `bitmap`. False: this game's drawText changes the font, noting it is not safe. */
export function drawStatus(bitmap: any, draw: () => void): boolean {
  let ink = inks.get(bitmap);
  if (!ink) inks.set(bitmap, (ink = { last: null, age: 0 }));
  const ops: Op[] = [{ name: '', args: [bitmap.width, bitmap.height], state: [], src: null }];
  let noting = true;
  let safe = true;
  let restore = () => {};
  const carryOut = (list: Op[]) => {
    const state = readState(bitmap);
    try {
      for (const op of list) {
        if (!op.name) continue;
        writeState(bitmap, op.state);
        bitmap[op.name](...op.args);
        if (op.name === 'drawText' && !sameList(readState(bitmap), op.state)) safe = false;
      }
    } finally {
      writeState(bitmap, state);
    }
  };
  const goDirect = () => {
    if (!noting) return;
    noting = false;
    restore();
    ink!.last = null;
    carryOut(ops);
    statusInkStats.direct++;
  };
  const props: Record<string, PropertyDescriptor> = {};
  for (const name of NOTED) {
    props[name] = {
      writable: true,
      value: (...args: any[]) => {
        // IN STARS AND TIME: its drawText first sets the font of the language, and texts are measured with it afterwards
        if (name === 'drawText' && typeof bitmap.loadOptionsFont === 'function') bitmap.loadOptionsFont();
        ops.push({ name, args, state: readState(bitmap), src: name === 'blt' ? sourceState(args[0]) : null });
      },
    };
  }
  for (const name of OTHER) {
    if (typeof bitmap[name] !== 'function') continue;
    props[name] = { writable: true, value: (...args: any[]) => { goDirect(); return bitmap[name](...args); } };
  }
  const proto = Object.getPrototypeOf(bitmap);
  for (const key of ['context', 'canvas']) {
    if (Object.getOwnPropertyDescriptor(bitmap, key)) continue;
    props[key] = { get() { goDirect(); return Reflect.get(proto, key, bitmap); } };
  }
  restore = override(bitmap, props);

  let done = false;
  try {
    draw();
    done = true;
  } finally {
    if (noting) {
      noting = false;
      restore();
      const last = done && ink.age < STATUS_REDRAW_EVERY ? ink.last : null;
      const part = last ? gaugeOnly(last, ops) : null;
      ink.last = null;
      if (part) {
        carryOut(part);
        ink.age++;
        statusInkStats[part.length ? 'partial' : 'skipped']++;
      } else {
        carryOut(ops);
        ink.age = 0;
        statusInkStats.full++;
      }
      if (done) ink.last = ops;
    }
  }
  return safe;
}

/** Called after the plugins are loaded. */
export function installStatusInk(runtime: Record<string, any>, log?: LogFn): boolean {
  const P = runtime.Window_BattleStatusUpgrade?.prototype;
  if (!P || P.__drStatusInk || !Object.prototype.hasOwnProperty.call(P, 'refresh')) return false;
  if (normalizedSource(P.refresh).replace(/;\}$/, '}') !== REFRESH.replace(/;\}$/, '}')) return false;
  P.__drStatusInk = true;
  const refresh = P.refresh;
  let on = true;
  let logged = false;
  P.refresh = function (this: any) {
    const contents = this.contents;
    if (!on || !contents || typeof contents.drawText !== 'function') return refresh.call(this);
    if (!drawStatus(contents, () => refresh.call(this))) {
      on = false;
      log?.('[compat] battle status: drawn in full every time (drawText changes the font)');
      return refresh.call(this);
    }
    if (!logged && statusInkStats.skipped + statusInkStats.partial > 100) {
      logged = true;
      log?.(`[compat] battle status only redrawn when it changed (${statusInkStats.skipped} skipped, ` +
        `${statusInkStats.partial} bar only, ${statusInkStats.full} full, ${statusInkStats.direct} direct)`);
    }
  };
  return true;
}

/**
 * With that plugin's "Status Visible" off, the normal status window is taken off the screen, but YEP_X_BattleSysATB
 * still draws names, icons and bars of all actors into it in every tick.
 */
export function installHiddenStatusSkip(runtime: Record<string, any>, log?: LogFn): boolean {
  const P = runtime.Window_BattleStatus?.prototype;
  const settings = runtime.SRD?.BattleStatusCustomizer;
  if (!P || typeof P.redrawATB !== 'function' || P.__drHiddenSkip || settings?.statusVisible !== false) return false;
  P.__drHiddenSkip = true;
  const redrawATB = P.redrawATB;
  let logged = false;
  P.redrawATB = function (this: any) {
    if (this.parent || settings.statusVisible !== false) return redrawATB.apply(this, arguments);
    if (!logged) {
      logged = true;
      log?.('[compat] battle status window that is not on the screen: not redrawn');
    }
  };
  return true;
}

const TEXT_COLOR = 'function(n){px=96+(n%8)*12+6;py=144+Math.floor(n/8)*12+6;returnthis.windowskin.getPixel(px,py);}';

/** Window_Base.textColor reads a pixel of the window picture for every text; the colours of a file stay the same. */
export function installTextColorCache(runtime: Record<string, any>, log?: LogFn): boolean {
  const P = runtime.Window_Base?.prototype;
  if (!P || P.__drTextColors || normalizedSource(P.textColor) !== TEXT_COLOR) return false;
  P.__drTextColors = true;
  const textColor = P.textColor;
  const known = new WeakMap<object, Map<any, any>>();
  P.textColor = function (this: any, n: any) {
    const skin = this.windowskin;
    if (!skin?._url || !skin.isReady?.()) return textColor.call(this, n);
    let colors = known.get(skin);
    if (!colors) {
      known.set(skin, (colors = new Map()));
      const setDirty = skin._setDirty;
      if (typeof setDirty === 'function') {
        // a plugin that changes the picture (tone, hue) ends up here
        skin._setDirty = function (this: any) {
          known.get(skin)?.clear();
          return setDirty.apply(this, arguments);
        };
      }
    }
    let color = colors.get(n);
    if (color === undefined) colors.set(n, (color = textColor.call(this, n)));
    return color;
  };
  log?.('[compat] text colors of the window picture are read once');
  return true;
}
