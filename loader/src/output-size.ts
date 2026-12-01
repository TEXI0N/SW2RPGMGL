/**
 * Output size of the MV/MZ engines: 1920x1080 (default) or 1280x720.
 *
 * The size has to be set before the screen's first context is created. The choice is a small text file next to the
 * launcher ("output.txt": 1080 or 720), changed in the Quick Menu; `"output": "720p"` in a game's mv-loader.json
 * overrides it. The Quick Menu, HUD and loading screens are laid out for 1280x720 and scaled with `uiScale`.
 */
import { log, type SwitchApi } from './log';

declare const screen: any;

export type OutputSize = '1080p' | '720p';

type Files = Pick<SwitchApi, 'readFileSync'> & Partial<Pick<SwitchApi, 'writeFileSync'>>;

let settingPath = '';
let active: OutputSize = '720p';
let saved: OutputSize = '1080p';
let forced: OutputSize | null = null;
let files: Files | null = null;

export function readOutputSetting(sw: Files, path: string): OutputSize {
  try {
    const bytes = sw.readFileSync(path);
    if (bytes && /^\s*720/.test(new TextDecoder().decode(bytes as any))) return '720p';
  } catch { /* not set */ }
  return '1080p';
}

/** Call before `screen.getContext()`. */
export function applyOutputSize(sw: Files | null, loaderDir: string, override?: OutputSize): OutputSize {
  files = sw;
  settingPath = `${loaderDir}/output.txt`;
  saved = sw ? readOutputSetting(sw, settingPath) : '1080p';
  forced = override ?? null;
  active = forced ?? saved;
  if (active === '1080p') {
    try {
      screen.width = 1920;
      screen.height = 1080;
    } catch { /* stays 1280x720 */ }
    if (!(screen?.width === 1920 && screen?.height === 1080)) active = '720p';
  }
  log(`[output] ${active} (${screen?.width}x${screen?.height})${forced ? ' from mv-loader.json' : ''}`);
  return active;
}

/** Quick Menu label; the setting counts from the next start of a game. */
export function outputLabel(): string {
  if (forced) return `Output: ${active} (mv-loader.json)`;
  return saved === active ? `Output: ${active}` : `Output: ${saved} (next start)`;
}

export function toggleOutputSize(): void {
  if (forced || !files?.writeFileSync || !settingPath) return;
  const next: OutputSize = saved === '1080p' ? '720p' : '1080p';
  try {
    files.writeFileSync(settingPath, new TextEncoder().encode(next === '720p' ? '720' : '1080') as any);
    saved = next;
    log(`[output] ${next} from the next start`);
  } catch (err) {
    log(`[output] could not save the setting: ${String(err)}`);
  }
}

/** Scale of the 1280x720 interface on this canvas: only the real screen is larger. */
export function uiScale(canvas: any): number {
  return canvas && typeof screen !== 'undefined' && canvas === screen && canvas.height > 720 ? canvas.height / 720 : 1;
}
