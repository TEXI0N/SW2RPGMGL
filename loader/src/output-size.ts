/**
 * Output size of the MV/MZ engines: 1920x1080 (default) or 1280x720.
 *
 * The size has to be set before the screen's first context is created, so it is a per-game setting in the launcher
 * (`"output": "720p"` in the game's sw2rpgmgl.json); the default is 1080p. The Quick Menu, HUD and loading screens are
 * laid out for 1280x720 and scaled with `uiScale`.
 */
import { allowConsole, log } from './log';

declare const screen: any;

export type OutputSize = '1080p' | '720p';

let active: OutputSize = '720p';

/** Call before `screen.getContext()`. `game` is the game's setting from the launcher. */
export function applyOutputSize(game?: OutputSize): OutputSize {
  active = game ?? '1080p';
  if (active === '1080p') {
    try {
      screen.width = 1920;
      screen.height = 1080;
    } catch { /* stays 1280x720 */ }
    if (!(screen?.width === 1920 && screen?.height === 1080)) active = '720p';
  }
  allowConsole();
  log(`[output] ${active} (${screen?.width}x${screen?.height})${game ? ' from the game settings' : ''}`);
  return active;
}

/** Scale of the 1280x720 interface on this canvas: only the real screen is larger. */
export function uiScale(canvas: any): number {
  return canvas && typeof screen !== 'undefined' && canvas === screen && canvas.height > 720 ? canvas.height / 720 : 1;
}
