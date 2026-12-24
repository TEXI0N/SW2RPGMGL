/**
 * Stick mouse (MV / MZ): a stick moves a mouse pointer for games made for the mouse, like the WOLF engine's
 * mouse modes. The pointer reaches RPG Maker through TouchInput, like the touch screen (input.ts).
 *   Right stick: R left click, ZL right click, ZR fast / precise, R3 shows / hides the pointer
 *   Left stick:  L left click, ZR right click, ZL fast / precise, L3 shows / hides the pointer
 *   Joy-Con:     the Joy-Con 2 mouse sensor (either Joy-Con, sensor side down on a surface, or a USB mouse)
 *                moves the pointer; L / R left click, ZL / ZR right click, L3 / R3 shows / hides the pointer
 * The game does not see the buttons the pointer uses, nor the left stick in the left stick mode.
 * Settings: "input": "mouse" | "mouse-left" | "mouse-joycon" (default: the gamepad), "pointer": "hidden" in
 * sw2rpgmgl.json.
 */
import { getSwitch, log } from './log';

export type StickMouseMode = 'off' | 'right' | 'left' | 'joycon';

export interface StickMouse {
  mode: StickMouseMode;
  hidden: boolean;
  precise: boolean;
  /** pointer in game coordinates; -1 until first placed */
  x: number;
  y: number;
  left: boolean;
  right: boolean;
  prevPressed: boolean[];
}

// standard gamepad mapping (nx.js): L 4, R 5, ZL 6, ZR 7, L3 10, R3 11; axes 0/1 left stick, 2/3 right stick
const BTN = { L: 4, R: 5, ZL: 6, ZR: 7, L3: 10, R3: 11 };

export function parseStickMouseMode(v: unknown): StickMouseMode {
  return v === 'mouse' ? 'right' : v === 'mouse-left' ? 'left' : v === 'mouse-joycon' ? 'joycon' : 'off';
}

/** The "input" value of a mode in sw2rpgmgl.json (undefined: the gamepad, not written). */
export function stickMouseSetting(m: StickMouseMode): string | undefined {
  return m === 'right' ? 'mouse' : m === 'left' ? 'mouse-left' : m === 'joycon' ? 'mouse-joycon' : undefined;
}

export const STICK_MOUSE_LABELS: Record<StickMouseMode, string> = {
  off: 'Gamepad',
  right: 'Mouse (Right Stick)',
  left: 'Mouse (Left Stick)',
  joycon: 'Mouse (Joy-Con)',
};

/** Set by the engine: saves the pointer settings (when R3 / L3 shows or hides it). */
export const stickMouseHooks: { saveSettings?: () => void } = {};

/** The pointer of this engine (one game per engine run). */
export const stickMouse: StickMouse = {
  mode: 'off', hidden: false, precise: false, x: -1, y: -1, left: false, right: false, prevPressed: [],
};

export function configureStickMouse(input: unknown, pointer: unknown): void {
  stickMouse.mode = parseStickMouseMode(input);
  stickMouse.hidden = pointer === 'hidden';
}

export function nextStickMouseMode(m: StickMouseMode): StickMouseMode {
  return m === 'off' ? 'right' : m === 'right' ? 'left' : m === 'left' ? 'joycon' : 'off';
}

/** Buttons of a mode (lists: any of them); ax / ay -1 when no stick moves the pointer. */
function buttonsFor(mode: StickMouseMode) {
  if (mode === 'joycon') {
    return { click: [BTN.L, BTN.R], right: [BTN.ZL, BTN.ZR], speed: [] as number[], hide: [BTN.L3, BTN.R3], ax: -1, ay: -1 };
  }
  const left = mode === 'left';
  return {
    click: [left ? BTN.L : BTN.R],
    right: [left ? BTN.ZR : BTN.ZL],
    speed: [left ? BTN.ZL : BTN.ZR],
    hide: [left ? BTN.L3 : BTN.R3],
    ax: left ? 0 : 2,
    ay: left ? 1 : 3,
  };
}

const EMPTY_PAD_BTN = Object.freeze({ pressed: false, touched: false, value: 0 });
const usedButtonsCache = new Map<string, Set<number>>();

function usedButtonsFor(mode: StickMouse['mode']): Set<number> {
  let s = usedButtonsCache.get(mode);
  if (!s) {
    const b = buttonsFor(mode);
    s = new Set([...b.click, ...b.right, ...b.speed, ...b.hide]);
    usedButtonsCache.set(mode, s);
  }
  return s;
}

/** A copy of `pad` without what the pointer uses (its buttons and, for the left stick, the stick). */
export function maskGamepadForMouse(sm: StickMouse, pad: any): any {
  if (sm.mode === 'off' || !pad) return pad;
  const b = buttonsFor(sm.mode);
  const used = usedButtonsFor(sm.mode);
  const srcBtns = pad.buttons ?? [];
  const buttons = new Array(srcBtns.length);
  for (let i = 0; i < srcBtns.length; i++) buttons[i] = used.has(i) ? EMPTY_PAD_BTN : srcBtns[i];
  const srcAxes = pad.axes ?? [];
  const axes = new Array(srcAxes.length);
  for (let i = 0; i < srcAxes.length; i++) axes[i] = (i === b.ax || i === b.ay) ? 0 : srcAxes[i];
  return {
    id: pad.id, index: pad.index, connected: pad.connected, mapping: pad.mapping, timestamp: pad.timestamp,
    buttons, axes,
  };
}

/**
 * A DOM-like mouse event for game position (x, y): pageX / pageY are chosen so that the game's own
 * Graphics.pageToCanvasX / Y gives (x, y) back. Plugins that keep their own pointer position from
 * TouchInput._onMouseMove (Drill_CoreOfInput's _drill_mouse_x: Drill picture / gauge buttons) see it too.
 */
export function pageEventAt(x: number, y: number, button = 0, buttons = 0): any {
  const G = (globalThis as any).Graphics;
  const inv = (f: any, v: number): number => {
    if (typeof f !== 'function') return v;
    try {
      const a = Number(f.call(G, 0));
      const k = (Number(f.call(G, 1000)) - a) / 1000;
      return Number.isFinite(k) && k !== 0 ? (v - a) / k : v;
    } catch {
      return v;
    }
  };
  const pageX = inv(G?.pageToCanvasX, x + 0.25);
  const pageY = inv(G?.pageToCanvasY, y + 0.25);
  return {
    pageX, pageY, clientX: pageX, clientY: pageY, screenX: pageX, screenY: pageY, x: pageX, y: pageY,
    button, buttons, ctrlKey: false, shiftKey: false, altKey: false, metaKey: false,
    target: G?._canvas ?? null, preventDefault() {}, stopPropagation() {},
  };
}

/** Tells TouchInput's mouse-move handler where the pointer is (the touch screen does this too). */
export function notifyMousePosition(TouchInput: any, x: number, y: number, held = false): void {
  const orange = orangeMouse('_onMouseMove');
  const hasMove = typeof TouchInput?._onMouseMove === 'function';
  if (!orange && !hasMove) return;
  const ev = pageEventAt(x, y, 0, held ? 1 : 0);
  if (hasMove) {
    try { TouchInput._onMouseMove(ev); } catch { /* a plugin hook failed */ }
  }
  if (orange) {
    try { orange(ev); } catch { /* ignore */ }
  }
}

/**
 * OrangeMouseData writes the pointer position and the mouse buttons into game variables / switches, from its
 * own mouse listeners on `document`, which get no events here (Daily Lives of My Countryside: arrow and
 * home buttons of the phone). Its handlers are called directly; other plugins' listeners are left alone, they
 * would see a click twice.
 */
function orangeMouse(name: '_onMouseMove' | '_onMouseDown' | '_onMouseUp'): ((ev: any) => void) | null {
  const O = (globalThis as any).OrangeMouseData;
  return typeof O?.[name] === 'function' ? (ev: any) => O[name](ev) : null;
}

/**
 * Drill_CoreOfInput keeps its own button state (drill_isLeftPressed / drill_isLeftTriggered), set only from
 * the browser's mouse events and its own touch hooks; its record functions change nothing else. Clicks that
 * reach TouchInput directly (touch screen, stick mouse) tell it too (A Simple Life's exploration buttons).
 * OrangeMouseData's button switches are set here too.
 */
export function notifyMouseButton(TouchInput: any, button: 'Left' | 'Right', down: boolean): void {
  const orange = orangeMouse(down ? '_onMouseDown' : '_onMouseUp');
  if (orange) {
    try { orange({ button: button === 'Right' ? 2 : 0, preventDefault() {}, stopPropagation() {} }); } catch { /* ignore */ }
  }
  const fn = TouchInput?.[`drill_COI_on${button}${down ? 'Down' : 'Up'}`];
  if (typeof fn !== 'function') return;
  try { fn.call(TouchInput, null); } catch { /* ignore */ }
}

function pressed(pad: any, i: number): boolean {
  return Boolean(pad?.buttons?.[i]?.pressed);
}

/** Lets go of the mouse buttons (Quick Menu opened, mode changed). */
export function releaseStickMouse(sm: StickMouse, TouchInput: any): void {
  if (sm.left) {
    sm.left = false;
    try {
      if (TouchInput) TouchInput._mousePressed = false;
      TouchInput?._onRelease?.(sm.x, sm.y);
    } catch { /* ignore */ }
    notifyMouseButton(TouchInput, 'Left', false);
  }
  sm.right = false;
}

const joycon = { opened: false, ready: false, buf: new Int32Array(8) };

/**
 * Pointer position from the Joy-Con 2 mouse sensor (game coordinates) and how many new samples came since the
 * last call, or null (no sensor / no sample yet).
 */
function readJoyConMouse(gw: number, gh: number): { x: number; y: number; fresh: number } | null {
  const n = (globalThis as any).__drNative;
  if (typeof n?.nmouseOpen !== 'function' || typeof n?.nmouseRead !== 'function') {
    if (!joycon.opened) {
      joycon.opened = true;
      log('[input] Joy-Con mouse: not supported by this runtime');
    }
    return null;
  }
  if (!joycon.opened) {
    joycon.opened = true;
    const rc = Number(n.nmouseOpen(Math.round(gw), Math.round(gh))) >>> 0;
    joycon.ready = rc === 0;
    log(`[input] Joy-Con mouse: ${joycon.ready ? 'ready' : `could not start (0x${rc.toString(16)})`}`);
  }
  if (!joycon.ready) return null;
  let s: Int32Array | null = null;
  try { s = n.nmouseRead(Math.round(gw), Math.round(gh), joycon.buf); } catch { s = null; }
  if (!s) return null;
  if (s[0] < 0) return null;
  return { x: Math.max(0, Math.min(gw - 1, s[0])), y: Math.max(0, Math.min(gh - 1, s[1])), fresh: s[5] };
}

/**
 * The sensor pointer trails the hand by the Joy-Con's report interval plus the frames the picture takes to reach
 * the screen. Like PC cursors, it is drawn a little ahead along its current motion (PREDICT_MS); when the hand
 * stops, the speed falls to 0 and the pointer settles on the real position. The first seconds of movement are
 * measured once (sensor samples / s against game frames / s) for the log.
 */
// The Joy-Con sends ~200 samples / s, so the lag left is the picture's way to the screen; more lead than this
// overshot when the hand stopped (33 and 20 ms did, tested on the Switch).
const PREDICT_MS = 12;
const PREDICT_MAX = 0.025; // the lead is at most this part of the game's width / height
const PREDICT_MIN_SPEED = 0.15; // game pixels / ms: slower (aiming at a button) gets no lead
const jcMotion = { px: -1, py: -1, t: 0, vx: 0, vy: 0 };

export function resetJoyConMotion(): void {
  jcMotion.px = -1;
  jcMotion.vx = 0;
  jcMotion.vy = 0;
}

function predictJoyCon(p: { x: number; y: number; fresh: number }, gw: number, gh: number,
  now: number): { x: number; y: number } {
  const m = jcMotion;
  if (m.px < 0 || now - m.t > 250) {
    m.vx = 0;
    m.vy = 0;
  } else if (p.fresh > 0) {
    const dt = Math.max(1, now - m.t);
    const vx = (p.x - m.px) / dt;
    const vy = (p.y - m.py) / dt;
    // slowing down (or turning) takes effect at once, speeding up is smoothed: no overshoot when the hand stops
    if (Math.hypot(vx, vy) < Math.hypot(m.vx, m.vy) || vx * m.vx + vy * m.vy < 0) {
      m.vx = vx;
      m.vy = vy;
    } else {
      m.vx = 0.5 * m.vx + 0.5 * vx;
      m.vy = 0.5 * m.vy + 0.5 * vy;
    }
  } else {
    m.vx = 0; // no new sample at ~200 / s: the hand is not moving
    m.vy = 0;
  }
  if (m.px < 0 || p.fresh > 0) {
    m.px = p.x;
    m.py = p.y;
    m.t = now;
  }
  const slow = Math.hypot(m.vx, m.vy) < PREDICT_MIN_SPEED;
  const lead = (v: number, size: number) =>
    slow ? 0 : Math.max(-size * PREDICT_MAX, Math.min(size * PREDICT_MAX, v * PREDICT_MS));
  return {
    x: Math.max(0, Math.min(gw - 1, p.x + lead(m.vx, gw))),
    y: Math.max(0, Math.min(gh - 1, p.y + lead(m.vy, gh))),
  };
}

/**
 * One frame: moves the pointer and presses / releases its buttons through TouchInput. Returns what changed
 * ('hidden' when the pointer was shown or hidden: the setting is saved by the caller).
 */
export function updateStickMouse(
  sm: StickMouse, pad: any, gw: number, gh: number, TouchInput: any,
): { moved: boolean; toggledHidden: boolean } {
  const out = { moved: false, toggledHidden: false };
  if (sm.mode === 'off' || !pad || gw <= 0 || gh <= 0) return out;
  const b = buttonsFor(sm.mode);
  const any = (list: number[]) => list.some((i) => pressed(pad, i));
  const down = (list: number[]) => list.some((i) => pressed(pad, i) && !sm.prevPressed[i]);
  if (down(b.speed)) sm.precise = !sm.precise;
  if (down(b.hide)) {
    sm.hidden = !sm.hidden;
    out.toggledHidden = true;
  }
  for (const i of [...b.click, ...b.right, ...b.speed, ...b.hide]) sm.prevPressed[i] = pressed(pad, i);

  if (sm.x < 0) { sm.x = gw / 2; sm.y = gh / 2; }
  const fx = b.ax >= 0 ? Number(pad.axes?.[b.ax] ?? 0) : 0;
  const fy = b.ay >= 0 ? Number(pad.axes?.[b.ay] ?? 0) : 0;
  const mag = Math.hypot(fx, fy);
  const dz = 0.15;
  if (sm.mode === 'joycon') {
    const raw = readJoyConMouse(gw, gh);
    if (raw) {
      const p = predictJoyCon(raw, gw, gh, performance.now());
      out.moved = Math.round(p.x) !== Math.round(sm.x) || Math.round(p.y) !== Math.round(sm.y);
      sm.x = p.x;
      sm.y = p.y;
    }
  } else if (mag > dz) {
    // slow near the centre for aiming, fast at full tilt (about 0.7 s across the screen)
    const t = Math.min(1, (mag - dz) / (1 - dz));
    const speed = (0.12 + 0.88 * t * t) * Math.max(gw, gh) / 42 * (sm.precise ? 0.3 : 1);
    const nx = Math.max(0, Math.min(gw - 1, sm.x + (fx / mag) * speed));
    const ny = Math.max(0, Math.min(gh - 1, sm.y + (fy / mag) * speed));
    out.moved = Math.round(nx) !== Math.round(sm.x) || Math.round(ny) !== Math.round(sm.y);
    sm.x = nx;
    sm.y = ny;
  }
  const x = Math.round(sm.x);
  const y = Math.round(sm.y);
  if (!TouchInput) return out;
  // Clicks go straight to TouchInput's inner functions (a game's own mouse handlers can be switched off by
  // plugins, e.g. Drill_CoreOfInput per scene: clicks then did nothing). Only the position also goes through
  // _onMouseMove, for plugins that keep their own pointer position from it (Drill picture buttons).
  try {
    if (out.moved) {
      notifyMousePosition(TouchInput, x, y, sm.left);
      if (sm.left) TouchInput._onMove?.(x, y);
      else if (typeof TouchInput._onHover === 'function') TouchInput._onHover(x, y); // MZ: hover
      else { TouchInput._x = x; TouchInput._y = y; }
    }
    const left = any(b.click);
    if (left !== sm.left) {
      sm.left = left;
      notifyMousePosition(TouchInput, x, y, left);
      TouchInput._mousePressed = left;
      if (left) TouchInput._onTrigger?.(x, y);
      else TouchInput._onRelease?.(x, y);
      notifyMouseButton(TouchInput, 'Left', left);
    }
    const right = any(b.right);
    if (right && !sm.right) TouchInput._onCancel?.(x, y);
    if (right !== sm.right) notifyMouseButton(TouchInput, 'Right', right);
    sm.right = right;
  } catch { /* a plugin's TouchInput hook failed: the pointer still moves */ }
  return out;
}

/** Writes "input" and "pointer" into the game's sw2rpgmgl.json, keeping the rest. */
export function saveStickMouseSettings(gameDir: string, sm: StickMouse, log?: (m: string) => void): boolean {
  const sw: any = getSwitch();
  if (!sw?.writeFileSync) return false;
  const path = `${gameDir}/sw2rpgmgl.json`;
  let obj: Record<string, unknown> = {};
  let text = '';
  try {
    const buf = sw.readFileSync(path);
    if (buf) text = new TextDecoder().decode(buf).replace(/^﻿/, '');
  } catch { /* no settings file yet */ }
  if (text.trim()) {
    try {
      const parsed = JSON.parse(text);
      if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) throw new Error('not an object');
      obj = parsed;
    } catch {
      log?.(`[input] ${path} is not valid JSON, not changed`);
      return false;
    }
  }
  const input = stickMouseSetting(sm.mode);
  if (input) obj.input = input;
  else delete obj.input;
  if (sm.hidden) obj.pointer = 'hidden';
  else delete obj.pointer;
  try {
    if (Object.keys(obj).length) sw.writeFileSync(path, JSON.stringify(obj, null, 2) + '\n');
    else sw.removeSync?.(path);
    return true;
  } catch (err) {
    log?.(`[input] could not write ${path}: ${String(err)}`);
    return false;
  }
}

/** True when the arrow with its tip at (x, y) reaches out of the game picture, into the black bars around it. */
export function pointerLeavesPicture(x: number, y: number, k: number, vp: { x: number; y: number; w: number; h: number }): boolean {
  return x - k < vp.x || y - k < vp.y || x + 13 * k > vp.x + vp.w || y + 21 * k > vp.y + vp.h;
}

/** Draws the arrow with its tip at (x, y); `k` = size (1 = 14x21 px). */
export function drawPointerArrow(ctx: any, x: number, y: number, k: number): void {
  ctx.save();
  if (typeof ctx.setTransform === 'function') ctx.setTransform(1, 0, 0, 1, 0, 0);
  ctx.globalAlpha = 1;
  ctx.globalCompositeOperation = 'source-over';
  ctx.translate(x, y);
  ctx.scale(k, k);
  ctx.beginPath();
  ctx.moveTo(0, 0);
  ctx.lineTo(0, 16);
  ctx.lineTo(4, 12.5);
  ctx.lineTo(7, 19);
  ctx.lineTo(9.5, 18);
  ctx.lineTo(6.5, 11.5);
  ctx.lineTo(11.5, 11.5);
  ctx.closePath();
  ctx.fillStyle = '#ffffff';
  ctx.strokeStyle = '#000000';
  ctx.lineWidth = 1.4;
  ctx.lineJoin = 'round';
  ctx.fill();
  ctx.stroke();
  ctx.restore();
}

let pixiPointer: { sprite: any; size: number } | null = null;

/**
 * WebGL games: the arrow as a small sprite, drawn over the frame at the pointer (game coordinates).
 * `uiK` = screen pixels per 720p unit / screen pixels per game pixel, so the arrow keeps its size on screen.
 */
export function renderPointerPixi(PIXI: any, renderer: any, sm: StickMouse, gamePxPerArrowPx: number,
  renderOverFn: (r: any, o: any) => void): void {
  if (sm.mode === 'off' || sm.hidden || sm.x < 0 || !PIXI?.Sprite || typeof OffscreenCanvas === 'undefined') return;
  const size = 2; // the canvas is drawn at 2x for a smooth edge
  if (!pixiPointer) {
    const c = new OffscreenCanvas(16 * size, 22 * size);
    drawPointerArrow(c.getContext('2d'), 1, 1, size);
    const doc = (globalThis as any).document;
    let tex: any;
    if (doc?.createElement) {
      const cn = doc.createElement('canvas');
      cn.width = c.width;
      cn.height = c.height;
      cn.getContext('2d').drawImage(c, 0, 0);
      tex = PIXI.Texture.from(cn);
    } else {
      tex = PIXI.Texture.from(c);
    }
    pixiPointer = { sprite: new PIXI.Sprite(tex), size };
  }
  const sp = pixiPointer.sprite;
  sp.x = sm.x;
  sp.y = sm.y;
  sp.scale.set(gamePxPerArrowPx / pixiPointer.size);
  renderOverFn(renderer, sp);
}
