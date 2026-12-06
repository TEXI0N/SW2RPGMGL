/**
 * Name entry for games that expect a physical keyboard (MV / MZ).
 *
 * Some games hide the name screen's letter grid (Window_NameInput) and read typed keys instead. The Switch
 * has no keyboard, so such a name screen could not be left. When Scene_Name starts with its letter grid
 * hidden or missing, the Switch software keyboard opens with the current name; the typed name goes into the
 * name box and is confirmed, as if Enter was pressed. Cancelling keeps the default name.
 * Name screens with the normal letter grid are left alone.
 *
 * nx.js has no `prompt()`: the keyboard is `navigator.virtualKeyboard` (the inline Switch keyboard), which
 * answers later through 'change' / 'submit' / 'geometrychange' events.
 */

type LogFn = (msg: string) => void;
type PromptFn = (message?: string, initial?: string) => string | null;

/** What `openSwitchKeyboard` needs of `navigator.virtualKeyboard`. */
export interface KeyboardLike {
  value: string;
  maxLength?: number;
  okButtonText?: string;
  boundingRect?: { width: number; height: number };
  show(): void;
  hide(): void;
  addEventListener(type: string, fn: () => void): void;
  removeEventListener(type: string, fn: () => void): void;
}

/** Cuts a typed name to the name box's limit (counted in characters, like Window_NameEdit#add). */
export function clampTypedName(text: string, maxLength: number): string {
  const chars = Array.from(String(text ?? '').replace(/[\r\n\t]/g, ' '));
  return (maxLength > 0 ? chars.slice(0, maxLength) : chars).join('');
}

/**
 * The Switch's full-screen keyboard with its own text box (__drNative.swkbdPrompt, nxjs-switch2/source/
 * pixels-switch.cc), like the keyboard of the VX Ace / XP engine. Null when this runtime has no such helper.
 */
function nativePrompt(maxLength: number, guide: string): PromptFn | null {
  const fn = (globalThis as any).__drNative?.swkbdPrompt;
  if (typeof fn !== 'function') return null;
  return (_msg?: string, initial?: string) => {
    const r = fn(String(initial ?? ''), maxLength > 0 ? maxLength : 0, guide);
    return typeof r === 'string' ? r : null;
  };
}

function defaultKeyboard(): KeyboardLike | null {
  try {
    const vk = (globalThis as any).navigator?.virtualKeyboard;
    return vk && typeof vk.show === 'function' ? vk : null;
  } catch {
    return null;
  }
}

/**
 * Opens the Switch keyboard with `initial`. `done(text)` gets the typed text, or null when it was cancelled.
 * `change(text)` follows the typing. Uses `prompt()` where it exists (synchronous), else the inline keyboard.
 * Returns false when there is no keyboard at all.
 */
export function openSwitchKeyboard(
  initial: string,
  maxLength: number,
  done: (text: string | null) => void,
  change?: (text: string) => void,
  keyboard?: KeyboardLike | null,
  promptFn?: PromptFn | null,
  guide = 'Enter text',
): boolean {
  const ask = promptFn ?? (keyboard ? null : nativePrompt(maxLength, guide)) ??
    (typeof (globalThis as any).prompt === 'function' ? (globalThis as any).prompt.bind(globalThis) : null);
  if (ask && !keyboard) {
    done(ask('Enter text', initial));
    return true;
  }
  const vk = keyboard ?? defaultKeyboard();
  if (!vk) return false;
  let finished = false;
  const finish = (text: string | null) => {
    if (finished) return;
    finished = true;
    vk.removeEventListener('change', onChange);
    vk.removeEventListener('submit', onSubmit);
    vk.removeEventListener('geometrychange', onGeometry);
    done(text);
  };
  const onChange = () => change?.(String(vk.value ?? ''));
  const onSubmit = () => finish(String(vk.value ?? ''));
  // hidden without 'submit' = cancelled (submit hides too, but its 'submit' comes after: wait a tick)
  const onGeometry = () => {
    const r = vk.boundingRect;
    if (r && r.width === 0 && r.height === 0) setTimeout(() => finish(null), 0);
  };
  vk.addEventListener('change', onChange);
  vk.addEventListener('submit', onSubmit);
  vk.addEventListener('geometrychange', onGeometry);
  try {
    if (maxLength > 0) vk.maxLength = maxLength;
    vk.okButtonText = 'OK';
    vk.value = initial;
    vk.show();
  } catch (err) {
    finish(null);
    throw err;
  }
  return true;
}

export function installNameKeyboard(
  runtime: Record<string, any>,
  log?: LogFn,
  promptFn?: PromptFn,
  keyboard?: KeyboardLike,
): boolean {
  const SceneName = runtime.Scene_Name?.prototype;
  if (!SceneName || typeof SceneName.update !== 'function' || SceneName.__drNameKeyboard) return false;
  // the full-screen keyboard first: touching navigator.virtualKeyboard creates an inline keyboard session
  if (!promptFn && !keyboard && !nativePrompt(0, '') && typeof (globalThis as any).prompt !== 'function' &&
    !defaultKeyboard()) return false;
  SceneName.__drNameKeyboard = true;

  const origUpdate = SceneName.update;
  SceneName.update = function (this: any, ...args: any[]) {
    const res = origUpdate.apply(this, args);
    if (this.__drKeyboardDone) return res;
    const edit = this._editWindow;
    const grid = this._inputWindow;
    // wait until the scene has faded in and the plugin's own setup (create/start) is done
    if (!edit || (typeof this.isBusy === 'function' && this.isBusy())) return res;
    this.__drKeyboardDone = true;
    if (grid && grid.visible && grid.active !== false) return res; // normal letter grid: nothing to do
    const max = Number(edit._maxLength) || 0;
    const current = typeof edit.name === 'function' ? String(edit.name()) : '';
    const scene = this;
    const onScene = () => !runtime.SceneManager?._scene || runtime.SceneManager._scene === scene;
    const setName = (text: string) => {
      edit._name = clampTypedName(text, max);
      edit._index = Array.from(edit._name).length;
      if (typeof edit.refresh === 'function') edit.refresh();
    };
    // The inline keyboard covers the lower half of the screen: show the name box above it while typing.
    const inline = !promptFn && (Boolean(keyboard) || (!nativePrompt(0, '') && typeof (globalThis as any).prompt !== 'function'));
    const prevY = edit.y;
    if (inline && typeof prevY === 'number') {
      const boxH = Number(runtime.Graphics?.boxHeight) || 624;
      edit.y = Math.max(0, Math.round(boxH * 0.08));
    }
    const finish = (typed: string | null) => {
      if (inline && typeof prevY === 'number') edit.y = prevY;
      if (!onScene()) return; // left the scene meanwhile
      if (typed != null && typed.trim().length > 0) setName(typed.trim());
      else if (typeof edit.restoreDefault === 'function') edit.restoreDefault();
      log?.(`[name] Switch keyboard for a keyboard-only name screen -> "${typeof edit.name === 'function' ? edit.name() : ''}"`);
      if (typeof scene.onInputOk === 'function') scene.onInputOk();
    };
    try {
      const opened = openSwitchKeyboard(current, max, finish, (t) => {
        if (onScene()) setName(t);
      }, keyboard, promptFn, 'Enter a name');
      if (!opened) log?.('[name] no Switch keyboard available');
    } catch (err) {
      log?.(`[name] keyboard failed: ${String(err)}`);
    }
    return res;
  };
  return true;
}
