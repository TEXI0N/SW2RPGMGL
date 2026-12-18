/**
 * Setting a window's width or height to the size it already has rebuilds nothing (MV / MZ).
 *
 * The stock setters rebuild the whole window frame and background (_refreshAllParts: new bitmaps, ~20 blits)
 * on every set, even to the same value; Window.move already skips that. Some plugins set the size in every frame
 * (a variable window's refresh() in its update()), which cost several ms per frame on the Switch. Only the stock
 * setters are replaced.
 */
import { isStock } from './stock-source';

type LogFn = (msg: string) => void;

export function installWindowSizeSkip(runtime: Record<string, any>, log?: LogFn): boolean {
  const WP = runtime.Window?.prototype;
  if (!WP || WP.__drSameSize) return false;
  let logged = false;
  let changed = false;
  for (const [prop, field] of [['width', '_width'], ['height', '_height']] as const) {
    const d = Object.getOwnPropertyDescriptor(WP, prop);
    if (!d?.set || !d.get || !isStock(prop === 'width' ? 'Window.width.set' : 'Window.height.set', d.set)) continue;
    const set = d.set;
    Object.defineProperty(WP, prop, {
      configurable: true,
      enumerable: d.enumerable,
      get: d.get,
      set(this: any, value: any) {
        if (this[field] === value) {
          if (!logged) {
            logged = true;
            log?.('[compat] window size set to the size it has: frame not rebuilt');
          }
          return;
        }
        set.call(this, value);
      },
    });
    changed = true;
  }
  if (changed) WP.__drSameSize = true;
  return changed;
}
