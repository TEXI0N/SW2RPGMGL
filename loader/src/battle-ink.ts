/**
 * MZ: DCP_BattleUI (its battle runs on the map) clears and redraws a full-screen bitmap in every frame of a battle:
 * header, enemy names, badges, command panel, 25-35 texts. Mostly nothing in it changed.
 *
 * While BattleView.drawBattle runs, the drawing calls on that bitmap are only noted down. When they are the same as
 * the ones it was last drawn with, nothing is drawn; otherwise they are carried out. The rest of drawBattle (sprites,
 * hit areas) runs as always. Code that uses the canvas itself (glow of a rising meter) gets the real one, after the
 * calls noted so far were carried out: such a frame is always drawn.
 */

type LogFn = (msg: string) => void;

/** Drawn anyway after this many skipped frames (a font that arrived late, ...). */
export const REDRAW_EVERY = 60;

const DRAW = ['clear', 'clearRect', 'fillRect', 'strokeRect', 'drawText'];
const OTHER = ['blt', 'fillAll', 'gradientFillRect', 'drawCircle', 'resize'];
const STATE = ['fontFace', 'fontSize', 'fontBold', 'fontItalic', 'textColor', 'outlineColor', 'outlineWidth'];

interface Op { name: string; args: any[]; state: any[] | null; bypass: any }
interface Ink { last: Op[] | null; age: number }

const inks = new WeakMap<object, Ink>();
export const battleInkStats = { drawn: 0, skipped: 0, direct: 0 };

function sameList(a: any[], b: any[]): boolean {
  if (a.length !== b.length) return false;
  for (let i = 0; i < a.length; i++) if (!Object.is(a[i], b[i])) return false;
  return true;
}

function sameOps(a: Op[] | null, b: Op[]): boolean {
  if (!a || a.length !== b.length) return false;
  for (let i = 0; i < b.length; i++) {
    const p = a[i], q = b[i];
    if (p.name !== q.name || p.bypass !== q.bypass || !sameList(p.args, q.args)) return false;
    if (q.state && (!p.state || !sameList(p.state, q.state))) return false;
  }
  return true;
}

/** Runs `draw` (which draws on `bitmap`); the bitmap is only touched when the result would differ. */
export function drawIfChanged(runtime: Record<string, any>, bitmap: any, draw: () => any): any {
  let ink = inks.get(bitmap);
  if (!ink) inks.set(bitmap, (ink = { last: null, age: 0 }));
  const DCP = runtime.DCP;
  const ops: Op[] = [];
  // texts are translated while they are drawn: the language is part of the picture
  ops.push({ name: '', args: [DCP?.locale?.(), bitmap._paintOpacity, bitmap.width, bitmap.height], state: null, bypass: null });
  let noting = true;
  let direct = false;

  // what the bitmap itself had under these names (sharp text gives some their own clear)
  const before = [...DRAW, ...OTHER, 'measureTextWidth', 'context', 'canvas']
    .map((k) => [k, Object.getOwnPropertyDescriptor(bitmap, k)] as const);

  const readState = () => STATE.map((k) => bitmap[k]);
  const writeState = (s: any[]) => { for (let i = 0; i < STATE.length; i++) bitmap[STATE[i]] = s[i]; };
  const stop = () => {
    noting = false;
    for (const [k, d] of before) {
      if (d) Object.defineProperty(bitmap, k, d);
      else delete bitmap[k];
    }
  };
  const carryOut = () => {
    const state = readState();
    const bypass = DCP?._bypassDrawTextTr;
    try {
      for (const op of ops) {
        if (!op.name) continue;
        if (op.state) {
          writeState(op.state);
          if (DCP) DCP._bypassDrawTextTr = op.bypass;
        }
        bitmap[op.name](...op.args);
      }
    } finally {
      writeState(state);
      if (DCP) DCP._bypassDrawTextTr = bypass;
    }
  };
  const goDirect = () => {
    if (!noting) return;
    stop();
    direct = true;
    ink!.last = null;
    carryOut();
  };

  const own = (key: string, value: any) =>
    Object.defineProperty(bitmap, key, { value, configurable: true, writable: true, enumerable: false });
  for (const name of DRAW) {
    if (typeof bitmap[name] !== 'function') continue;
    const text = name === 'drawText';
    own(name, (...args: any[]) => {
      ops.push({ name, args, state: text ? readState() : null, bypass: text ? DCP?._bypassDrawTextTr : null });
    });
  }
  for (const name of OTHER) {
    if (typeof bitmap[name] !== 'function') continue;
    own(name, (...args: any[]) => {
      goDirect();
      return bitmap[name](...args);
    });
  }
  let measuring = false;
  if (typeof bitmap.measureTextWidth === 'function') {
    const measure = bitmap.measureTextWidth;
    own('measureTextWidth', (text: any) => {
      measuring = true;
      try { return measure.call(bitmap, text); } finally { measuring = false; }
    });
  }
  const proto = Object.getPrototypeOf(bitmap);
  const standIn = (key: string) => {
    const mine = before.find(([k]) => k === key)![1];
    const real = () => (mine ? (mine.get ? mine.get.call(bitmap) : mine.value) : Reflect.get(proto, key, bitmap));
    let proxy: any = null;
    Object.defineProperty(bitmap, key, {
      configurable: true,
      enumerable: false,
      get() {
        if (measuring) return real();
        return (proxy ??= new Proxy({}, {
          get(_t, p) {
            goDirect();
            const target = bitmap[key];
            const v = target[p];
            return typeof v === 'function' ? v.bind(target) : v;
          },
          set(_t, p, v) {
            goDirect();
            bitmap[key][p] = v;
            return true;
          },
        }));
      },
    });
  };
  standIn('context');
  standIn('canvas');

  let done = false;
  try {
    const r = draw();
    done = true;
    return r;
  } finally {
    if (noting) {
      stop();
      if (done && ink.age < REDRAW_EVERY && sameOps(ink.last, ops)) {
        ink.age++;
        battleInkStats.skipped++;
      } else {
        ink.last = null;
        carryOut();
        if (done) ink.last = ops;
        ink.age = 0;
        battleInkStats.drawn++;
      }
    } else if (direct) {
      battleInkStats.direct++;
    }
  }
}

/** Called after the plugins are loaded. */
export function installBattleInkSkip(runtime: Record<string, any>, log?: LogFn): boolean {
  const SM = runtime.Scene_Map?.prototype;
  if (!SM || !runtime.DCPNative || !runtime.DCPMapUI || SM.__drBattleInk || typeof SM.update !== 'function') return false;
  SM.__drBattleInk = true;
  let patched: any = null;
  let logged = false;
  const update = SM.update;
  SM.update = function (this: any) {
    const view = this._dcpBattleView;
    if (view) {
      const P = Object.getPrototypeOf(view);
      if (P !== patched && typeof P?.drawBattle === 'function' && !Object.prototype.hasOwnProperty.call(P, '__drBattleInk')) {
        patched = P;
        P.__drBattleInk = true;
        const drawBattle = P.drawBattle;
        P.drawBattle = function (this: any) {
          const bitmap = this.ink?.bitmap;
          if (!bitmap || typeof bitmap.drawText !== 'function') return drawBattle.apply(this, arguments);
          const args = arguments;
          const r = drawIfChanged(runtime, bitmap, () => drawBattle.apply(this, args));
          if (!logged && battleInkStats.skipped) {
            logged = true;
            log?.('[mz-compat] DCP_BattleUI: battle screen only redrawn when something in it changed');
          }
          return r;
        };
      }
    }
    return update.apply(this, arguments);
  };
  return true;
}
