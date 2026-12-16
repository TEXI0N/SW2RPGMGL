/**
 * + on the loading screen: back to the game list. Watches the real buttons (without the game's button map)
 * between the loading steps until the game's first scene starts; the caller stops it then.
 */
import { getRawGamepads } from './button-map';

const PLUS = 9;
let activeStop: (() => void) | null = null;

/** An error screen took over (its + exits to hbmenu): no cancel any more. */
export function stopLoadingCancel(): void {
  activeStop?.();
}

export function watchLoadingCancel(onCancel: () => void): () => void {
  let stopped = false;
  const tick = () => {
    if (stopped) return;
    try {
      const pads = getRawGamepads();
      if (pads) {
        for (const pad of pads) {
          if (pad?.connected !== false && pad?.buttons?.[PLUS]?.pressed) {
            stopped = true;
            onCancel();
            return;
          }
        }
      }
    } catch { /* no gamepad yet */ }
    setTimeout(tick, 50);
  };
  setTimeout(tick, 300); // a + still held from the game list is not a cancel
  activeStop = () => { stopped = true; activeStop = null; };
  return activeStop;
}
