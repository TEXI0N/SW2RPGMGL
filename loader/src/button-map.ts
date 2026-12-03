/**
 * Per-game button map from the launcher's game settings: `sw2rpgmgl.json` `"buttons": {"A": "B", "ZL": "None"}`.
 * Each listed Switch button does what the named one does ("None": nothing). Installed by wrapping
 * `navigator.getGamepads()`, so RPG Maker, plugins and the loader all see the same buttons; the Quick Menu reads
 * the real buttons (getRawGamepads) so it always works. Minus (Quick Menu) is never remapped.
 */
import { getSwitch } from './log';

export const BUTTON_NAMES = ['A', 'B', 'X', 'Y', 'L', 'R', 'ZL', 'ZR', 'Plus', 'LStick', 'RStick'] as const;
export type ButtonName = (typeof BUTTON_NAMES)[number];
export type ButtonMap = Partial<Record<ButtonName, ButtonName | 'None'>>;

export const BUTTON_LABELS: Record<ButtonName, string> = {
  A: 'A', B: 'B', X: 'X', Y: 'Y', L: 'L', R: 'R', ZL: 'ZL', ZR: 'ZR', Plus: '+', LStick: 'L3', RStick: 'R3',
};

/** Standard Gamepad indices as nx.js reports the Switch buttons. */
const BUTTON_INDEX: Record<ButtonName, number> = {
  B: 0, A: 1, Y: 2, X: 3, L: 4, R: 5, ZL: 6, ZR: 7, Plus: 9, LStick: 10, RStick: 11,
};

const isName = (v: unknown): v is ButtonName => typeof v === 'string' && (BUTTON_NAMES as readonly string[]).includes(v);

/** Valid entries of a `buttons` object that change something; undefined when nothing does. */
export function parseButtonMap(raw: unknown): ButtonMap | undefined {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return undefined;
  const map: ButtonMap = {};
  let changed = false;
  for (const [k, v] of Object.entries(raw as Record<string, unknown>)) {
    if (!isName(k) || !(isName(v) || v === 'None') || v === k) continue;
    map[k] = v;
    changed = true;
  }
  return changed ? map : undefined;
}

interface ButtonLike {
  pressed: boolean;
  touched: boolean;
  value: number;
}

/** Returns the buttons of a pad as the game should see them. */
export function remapButtons(src: readonly ButtonLike[], map: ButtonMap): ButtonLike[] {
  const out: ButtonLike[] = Array.from(src);
  for (const name of BUTTON_NAMES) {
    const i = BUTTON_INDEX[name];
    if (i < out.length) out[i] = { pressed: false, touched: false, value: 0 };
  }
  for (const name of BUTTON_NAMES) {
    const target = map[name] ?? name;
    if (target === 'None') continue;
    const b = src[BUTTON_INDEX[name]];
    const o = out[BUTTON_INDEX[target]];
    if (!b || !o) continue;
    o.pressed = o.pressed || !!b.pressed;
    o.touched = o.touched || !!b.touched;
    o.value = Math.max(o.value, Number(b.value) || 0);
  }
  return out;
}

let activeMap: ButtonMap | undefined;
let rawGetGamepads: (() => any) | null = null;

export function getButtonMap(): ButtonMap | undefined {
  return activeMap;
}

/** Changes the map while the game runs (Quick Menu). */
export function setButtonMap(map: ButtonMap | undefined): void {
  activeMap = map;
}

/** The real pad state, without the map (the Quick Menu uses it). */
export function getRawGamepads(): any {
  if (rawGetGamepads) return rawGetGamepads();
  return (globalThis as any).navigator?.getGamepads?.() ?? null;
}

function describe(map: ButtonMap | undefined): string {
  return Object.entries(map ?? {})
    .map(([k, v]) => `${k}->${v}`)
    .join(', ') || 'default';
}

export function installButtonMap(target: any, map: ButtonMap | undefined, log?: (msg: string) => void): boolean {
  const nav = target?.navigator;
  if (!nav || typeof nav.getGamepads !== 'function' || nav.__drButtonMap) return false;
  const original = nav.getGamepads.bind(nav);
  const wrap = (pad: any) => {
    if (!pad || !pad.buttons) return pad;
    return {
      id: pad.id,
      index: pad.index,
      connected: pad.connected,
      mapping: pad.mapping,
      timestamp: pad.timestamp,
      axes: pad.axes,
      buttons: remapButtons(pad.buttons, activeMap!),
      vibrationActuator: pad.vibrationActuator,
      hapticActuators: pad.hapticActuators,
    };
  };
  const getGamepads = () => {
    const pads = original();
    if (!activeMap || !pads) return pads;
    return Array.from(pads as ArrayLike<any>, wrap);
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
  if (map) log?.(`[buttons] per-game button map: ${describe(map)}`);
  return true;
}

/**
 * Writes the map into the game's sw2rpgmgl.json, keeping everything else in it (an mv-loader.json, the older name,
 * is replaced). Returns false when the file cannot be read as JSON or written.
 */
export function saveButtonMap(gameDir: string, map: ButtonMap | undefined, log?: (msg: string) => void): boolean {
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
  try {
    if (Object.keys(obj).length) sw.writeFileSync(newPath, JSON.stringify(obj, null, 2) + '\n');
    else if (source === newPath) sw.removeSync?.(newPath);
    if (source === oldPath) sw.removeSync?.(oldPath);
  } catch (err) {
    log?.(`[buttons] could not save ${newPath}: ${String(err)}`);
    return false;
  }
  log?.(`[buttons] saved: ${describe(map)}`);
  return true;
}
