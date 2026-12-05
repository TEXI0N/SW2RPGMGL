/**
 * Per-game controls from the launcher's game settings / the Quick Menu, in the game's `sw2rpgmgl.json`:
 * - `"buttons": {"A": "B", "ZL": "None", "Minus": "X"}`: each listed Switch button does what the named one does
 *   ("None": nothing). "Minus" is the short tap of − (holding − always opens the Quick Menu).
 * - `"keys": {"L": "Q", "Minus": "F5"}`: the button presses that keyboard key instead.
 * Installed by wrapping `navigator.getGamepads()`, so RPG Maker, plugins and the loader all see the same buttons;
 * keys are sent as keydown / keyup events to the document and window. The Quick Menu reads the real buttons
 * (getRawGamepads), so a mapping can never lock it.
 */
import { getSwitch } from './log';

export const BUTTON_NAMES = ['A', 'B', 'X', 'Y', 'L', 'R', 'ZL', 'ZR', 'Plus', 'LStick', 'RStick'] as const;
export type ButtonName = (typeof BUTTON_NAMES)[number];
/** Buttons that can be mapped: the buttons above and the short tap of Minus. */
export const SOURCE_NAMES = [...BUTTON_NAMES, 'Minus'] as const;
export type SourceName = (typeof SOURCE_NAMES)[number];
export type ButtonMap = Partial<Record<SourceName, ButtonName | 'None'>>;
export type KeyMap = Partial<Record<SourceName, string>>;

export const BUTTON_LABELS: Record<SourceName, string> = {
  A: 'A', B: 'B', X: 'X', Y: 'Y', L: 'L', R: 'R', ZL: 'ZL', ZR: 'ZR', Plus: '+', LStick: 'L3', RStick: 'R3',
  Minus: '- (tap)',
};

/** Keyboard keys a button can press (the same list in every engine and in the launcher). */
export const KEY_NAMES: string[] = [
  'Enter', 'Escape', 'Space', 'Shift', 'Ctrl', 'Alt', 'Tab', 'Backspace',
  'Up', 'Down', 'Left', 'Right', 'PageUp', 'PageDown', 'Home', 'End', 'Insert', 'Delete',
  ...'ABCDEFGHIJKLMNOPQRSTUVWXYZ'.split(''),
  ...'0123456789'.split(''),
  ...Array.from({ length: 12 }, (_, i) => `F${i + 1}`),
];

const SPECIAL_KEYS: Record<string, [number, string, string]> = {
  Enter: [13, 'Enter', 'Enter'], Escape: [27, 'Escape', 'Escape'], Space: [32, ' ', 'Space'],
  Shift: [16, 'Shift', 'ShiftLeft'], Ctrl: [17, 'Control', 'ControlLeft'], Alt: [18, 'Alt', 'AltLeft'],
  Tab: [9, 'Tab', 'Tab'], Backspace: [8, 'Backspace', 'Backspace'],
  Up: [38, 'ArrowUp', 'ArrowUp'], Down: [40, 'ArrowDown', 'ArrowDown'],
  Left: [37, 'ArrowLeft', 'ArrowLeft'], Right: [39, 'ArrowRight', 'ArrowRight'],
  PageUp: [33, 'PageUp', 'PageUp'], PageDown: [34, 'PageDown', 'PageDown'], Home: [36, 'Home', 'Home'],
  End: [35, 'End', 'End'], Insert: [45, 'Insert', 'Insert'], Delete: [46, 'Delete', 'Delete'],
};

/** keyCode, key and code of a key name (as a browser reports them). */
export function keyInfo(name: string): { keyCode: number; key: string; code: string } | null {
  const s = SPECIAL_KEYS[name];
  if (s) return { keyCode: s[0], key: s[1], code: s[2] };
  if (/^[A-Z]$/.test(name)) return { keyCode: name.charCodeAt(0), key: name.toLowerCase(), code: `Key${name}` };
  if (/^[0-9]$/.test(name)) return { keyCode: 48 + Number(name), key: name, code: `Digit${name}` };
  const f = /^F([1-9]|1[0-2])$/.exec(name);
  if (f) return { keyCode: 111 + Number(f[1]), key: name, code: name };
  return null;
}

/** Standard Gamepad indices as nx.js reports the Switch buttons. */
const BUTTON_INDEX: Record<SourceName, number> = {
  B: 0, A: 1, Y: 2, X: 3, L: 4, R: 5, ZL: 6, ZR: 7, Minus: 8, Plus: 9, LStick: 10, RStick: 11,
};

const isButton = (v: unknown): v is ButtonName => typeof v === 'string' && (BUTTON_NAMES as readonly string[]).includes(v);
const isSource = (v: unknown): v is SourceName => typeof v === 'string' && (SOURCE_NAMES as readonly string[]).includes(v);

/** Valid entries of a `buttons` object that change something; undefined when nothing does. */
export function parseButtonMap(raw: unknown): ButtonMap | undefined {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return undefined;
  const map: ButtonMap = {};
  let changed = false;
  for (const [k, v] of Object.entries(raw as Record<string, unknown>)) {
    if (!isSource(k) || !(isButton(v) || v === 'None') || v === k) continue;
    map[k] = v;
    changed = true;
  }
  return changed ? map : undefined;
}

/** Valid entries of a `keys` object; undefined when there are none. */
export function parseKeyMap(raw: unknown): KeyMap | undefined {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return undefined;
  const map: KeyMap = {};
  let any = false;
  for (const [k, v] of Object.entries(raw as Record<string, unknown>)) {
    if (!isSource(k) || typeof v !== 'string' || !keyInfo(v)) continue;
    map[k] = v;
    any = true;
  }
  return any ? map : undefined;
}

interface ButtonLike {
  pressed: boolean;
  touched: boolean;
  value: number;
}

/**
 * Returns the buttons of a pad as the game should see them. Buttons with a key do nothing as buttons; while
 * `minusPulse` is set, the target of the − tap is pressed.
 */
export function remapButtons(src: readonly ButtonLike[], map: ButtonMap, keys?: KeyMap, minusPulse = false): ButtonLike[] {
  const out: ButtonLike[] = Array.from(src);
  for (const name of BUTTON_NAMES) {
    const i = BUTTON_INDEX[name];
    if (i < out.length) out[i] = { pressed: false, touched: false, value: 0 };
  }
  for (const name of BUTTON_NAMES) {
    const target = keys?.[name] ? 'None' : map[name] ?? name;
    if (target === 'None') continue;
    const b = src[BUTTON_INDEX[name]];
    const o = out[BUTTON_INDEX[target]];
    if (!b || !o) continue;
    o.pressed = o.pressed || !!b.pressed;
    o.touched = o.touched || !!b.touched;
    o.value = Math.max(o.value, Number(b.value) || 0);
  }
  const minusTarget = map.Minus;
  if (minusPulse && minusTarget && minusTarget !== 'None' && !keys?.Minus) {
    const o = out[BUTTON_INDEX[minusTarget]];
    if (o) {
      o.pressed = true;
      o.touched = true;
      o.value = 1;
    }
  }
  return out;
}

let activeMap: ButtonMap | undefined;
let activeKeys: KeyMap | undefined;
let rawGetGamepads: (() => any) | null = null;
let minusPulseUntil = 0;
const heldKeys = new Set<string>();

export function getButtonMap(): ButtonMap | undefined {
  return activeMap;
}

export function getKeyMap(): KeyMap | undefined {
  return activeKeys;
}

/** Changes the controls while the game runs (Quick Menu). */
export function setButtonMap(map: ButtonMap | undefined, keys: KeyMap | undefined): void {
  activeMap = map;
  activeKeys = keys;
}

/** True when the short tap of − does something other than the game's own Minus button. */
export function hasMinusMapping(): boolean {
  return Boolean(activeMap?.Minus || activeKeys?.Minus);
}

/** The short tap of − was made: its mapped button or key is pressed for a moment (about 4 frames). */
export function pulseMinus(): void {
  minusPulseUntil = performance.now() + 70;
}

/** The real pad state, without the map (the Quick Menu uses it). */
export function getRawGamepads(): any {
  if (rawGetGamepads) return rawGetGamepads();
  return (globalThis as any).navigator?.getGamepads?.() ?? null;
}

function describe(map: ButtonMap | undefined, keys: KeyMap | undefined): string {
  const parts = [
    ...Object.entries(map ?? {}).map(([k, v]) => `${k}->${v}`),
    ...Object.entries(keys ?? {}).map(([k, v]) => `${k}->key ${v}`),
  ];
  return parts.join(', ') || 'default';
}

function sendKey(target: any, down: boolean, name: string): void {
  const info = keyInfo(name);
  if (!info) return;
  const type = down ? 'keydown' : 'keyup';
  for (const t of [target.document, target]) {
    if (!t || typeof t.dispatchEvent !== 'function') continue;
    try {
      const EventCtor = target.KeyboardEvent ?? target.Event ?? (globalThis as any).Event;
      const ev: any = new EventCtor(type, { bubbles: true, cancelable: true });
      const props: Record<string, unknown> = {
        keyCode: info.keyCode, which: info.keyCode, charCode: 0, key: info.key, code: info.code,
        shiftKey: name === 'Shift' && down, ctrlKey: name === 'Ctrl' && down, altKey: name === 'Alt' && down,
        metaKey: false, repeat: false, location: 0,
      };
      for (const [k, v] of Object.entries(props)) {
        try { Object.defineProperty(ev, k, { value: v, configurable: true }); } catch { /* read-only */ }
      }
      t.dispatchEvent(ev);
    } catch { /* no events here */ }
  }
}

/** Presses / releases the keys of the buttons that have one (called whenever the pads are read). */
function updateKeys(target: any, pads: ArrayLike<any> | null): void {
  const want = new Set<string>();
  if (activeKeys) {
    for (const [src, key] of Object.entries(activeKeys)) {
      if (!key) continue;
      if (src === 'Minus') {
        if (performance.now() < minusPulseUntil) want.add(key);
        continue;
      }
      const idx = BUTTON_INDEX[src as SourceName];
      for (const pad of Array.from(pads ?? [])) {
        if (pad?.buttons?.[idx]?.pressed) want.add(key);
      }
    }
  }
  for (const key of Array.from(heldKeys)) {
    if (!want.has(key)) {
      heldKeys.delete(key);
      sendKey(target, false, key);
    }
  }
  for (const key of want) {
    if (!heldKeys.has(key)) {
      heldKeys.add(key);
      sendKey(target, true, key);
    }
  }
}

export function installButtonMap(
  target: any,
  map: ButtonMap | undefined,
  log?: (msg: string) => void,
  keys?: KeyMap,
): boolean {
  const nav = target?.navigator;
  if (!nav || typeof nav.getGamepads !== 'function' || nav.__drButtonMap) return false;
  const original = nav.getGamepads.bind(nav);
  const wrap = (pad: any, pulse: boolean) => {
    if (!pad || !pad.buttons) return pad;
    return {
      id: pad.id,
      index: pad.index,
      connected: pad.connected,
      mapping: pad.mapping,
      timestamp: pad.timestamp,
      axes: pad.axes,
      buttons: remapButtons(pad.buttons, activeMap ?? {}, activeKeys, pulse),
      vibrationActuator: pad.vibrationActuator,
      hapticActuators: pad.hapticActuators,
    };
  };
  const getGamepads = () => {
    const pads = original();
    if (activeKeys || heldKeys.size) updateKeys(target, pads);
    if ((!activeMap && !activeKeys) || !pads) return pads;
    const pulse = performance.now() < minusPulseUntil;
    return Array.from(pads as ArrayLike<any>, (p) => wrap(p, pulse));
  };
  try {
    Object.defineProperty(nav, 'getGamepads', { value: getGamepads, configurable: true, writable: true });
    Object.defineProperty(nav, '__drButtonMap', { value: true, configurable: true });
  } catch (err) {
    log?.(`[buttons] could not install the button map: ${String(err)}`);
    return false;
  }
  rawGetGamepads = original;
  activeMap = map;
  activeKeys = keys;
  if (map || keys) log?.(`[buttons] per-game controls: ${describe(map, keys)}`);
  return true;
}

/**
 * Writes the controls into the game's sw2rpgmgl.json, keeping everything else in it (an mv-loader.json, the older
 * name, is replaced). Returns false when the file cannot be read as JSON or written.
 */
export function saveButtonMap(
  gameDir: string,
  map: ButtonMap | undefined,
  log: ((msg: string) => void) | undefined,
  keys: KeyMap | undefined,
): boolean {
  const sw: any = getSwitch();
  if (!sw?.writeFileSync) return false;
  const newPath = `${gameDir}/sw2rpgmgl.json`;
  const oldPath = `${gameDir}/mv-loader.json`;
  let source: string | null = null;
  let text: string | null = null;
  for (const p of [newPath, oldPath]) {
    try {
      const buf = sw.readFileSync(p);
      if (buf) {
        source = p;
        text = new TextDecoder().decode(buf).replace(/^﻿/, '');
        break;
      }
    } catch { /* not there */ }
  }
  let obj: Record<string, unknown> = {};
  if (text && text.trim()) {
    try {
      const parsed = JSON.parse(text);
      if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) throw new Error('not an object');
      obj = parsed;
    } catch (err) {
      log?.(`[buttons] ${source} is not valid JSON, not changed: ${String(err)}`);
      return false;
    }
  }
  if (map && Object.keys(map).length) obj.buttons = map;
  else delete obj.buttons;
  if (keys && Object.keys(keys).length) obj.keys = keys;
  else delete obj.keys;
  try {
    if (Object.keys(obj).length) sw.writeFileSync(newPath, JSON.stringify(obj, null, 2) + '\n');
    else if (source === newPath) sw.removeSync?.(newPath);
    if (source === oldPath) sw.removeSync?.(oldPath);
  } catch (err) {
    log?.(`[buttons] could not save ${newPath}: ${String(err)}`);
    return false;
  }
  log?.(`[buttons] saved: ${describe(map, keys)}`);
  return true;
}
