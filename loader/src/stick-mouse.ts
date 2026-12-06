/**
 * Stick mouse (MV / MZ): a stick moves a mouse pointer for games made for the mouse, like the WOLF engine's
 * mouse modes. The pointer reaches RPG Maker through TouchInput, like the touch screen (input.ts).
 *   Right stick: R left click, ZL right click, ZR fast / precise, R3 shows / hides the pointer
 *   Left stick:  L left click, ZR right click, ZL fast / precise, L3 shows / hides the pointer
 * The game does not see the buttons the pointer uses, nor the left stick in the left stick mode.
 * Settings: "input": "mouse" | "mouse-left" (default: the gamepad), "pointer": "hidden" in sw2rpgmgl.json.
 */
import { getSwitch } from './log';

export type StickMouseMode = 'off' | 'right' | 'left';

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
  return v === 'mouse' ? 'right' : v === 'mouse-left' ? 'left' : 'off';
}

export const STICK_MOUSE_LABELS: Record<StickMouseMode, string> = {
  off: 'Gamepad',
  right: 'Mouse (Right Stick)',
  left: 'Mouse (Left Stick)',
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
  return m === 'off' ? 'right' : m === 'right' ? 'left' : 'off';
}

function buttonsFor(mode: StickMouseMode) {
  const left = mode === 'left';
  return {
    click: left ? BTN.L : BTN.R,
    right: left ? BTN.ZR : BTN.ZL,
    speed: left ? BTN.ZL : BTN.ZR,
    hide: left ? BTN.L3 : BTN.R3,
    ax: left ? 0 : 2,
    ay: left ? 1 : 3,
  };
}

/** A copy of `pad` without what the pointer uses (its buttons and, for the left stick, the stick). */
export function maskGamepadForMouse(sm: StickMouse, pad: any): any {
  if (sm.mode === 'off' || !pad) return pad;
  const b = buttonsFor(sm.mode);
  const used = new Set([b.click, b.right, b.speed, b.hide]);
  const buttons = Array.from(pad.buttons ?? [], (btn: any, i: number) =>
    used.has(i) ? { pressed: false, touched: false, value: 0 } : btn);
  const axes = Array.from(pad.axes ?? [], (v: any, i: number) => (i === b.ax || i === b.ay ? 0 : v));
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
  if (typeof TouchInput?._onMouseMove !== 'function') return;
  try { TouchInput._onMouseMove(pageEventAt(x, y, 0, held ? 1 : 0)); } catch { /* a plugin hook failed */ }
}

/**
 * Drill_CoreOfInput keeps its own button state (drill_isLeftPressed / drill_isLeftTriggered), set only from
 * the browser's mouse events and its own touch hooks; its record functions change nothing else. Clicks that
 * reach TouchInput directly (touch screen, stick mouse) tell it too (A Simple Life's exploration buttons).
 */
export function notifyDrillButton(TouchInput: any, button: 'Left' | 'Right', down: boolean): void {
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
    notifyDrillButton(TouchInput, 'Left', false);
  }
  sm.right = false;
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
  const down = (i: number) => pressed(pad, i) && !sm.prevPressed[i];
  if (down(b.speed)) sm.precise = !sm.precise;
  if (down(b.hide)) {
    sm.hidden = !sm.hidden;
    out.toggledHidden = true;
  }
  for (const i of [b.click, b.right, b.speed, b.hide]) sm.prevPressed[i] = pressed(pad, i);

  if (sm.x < 0) { sm.x = gw / 2; sm.y = gh / 2; }
  const fx = Number(pad.axes?.[b.ax] ?? 0);
  const fy = Number(pad.axes?.[b.ay] ?? 0);
  const mag = Math.hypot(fx, fy);
  const dz = 0.15;
  if (mag > dz) {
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
    const left = pressed(pad, b.click);
    if (left !== sm.left) {
      sm.left = left;
      notifyMousePosition(TouchInput, x, y, left);
      TouchInput._mousePressed = left;
      if (left) TouchInput._onTrigger?.(x, y);
      else TouchInput._onRelease?.(x, y);
      notifyDrillButton(TouchInput, 'Left', left);
    }
    const right = pressed(pad, b.right);
    if (right && !sm.right) TouchInput._onCancel?.(x, y);
    if (right !== sm.right) notifyDrillButton(TouchInput, 'Right', right);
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
  if (sm.mode === 'off') delete obj.input;
  else obj.input = sm.mode === 'left' ? 'mouse-left' : 'mouse';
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
