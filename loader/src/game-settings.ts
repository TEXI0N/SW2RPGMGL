/** Changes the game's sw2rpgmgl.json from inside the game: reads it, lets `change` edit it and writes it back. */
import { getSwitch } from './log';

export function updateGameSettings(
  gameDir: string,
  tag: string,
  change: (settings: Record<string, unknown>) => void,
  log?: (m: string) => void,
): boolean {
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
      log?.(`${tag} ${path} is not valid JSON, not changed`);
      return false;
    }
  }
  change(obj);
  try {
    if (Object.keys(obj).length) sw.writeFileSync(path, JSON.stringify(obj, null, 2) + '\n');
    else sw.removeSync?.(path);
    return true;
  } catch (err) {
    log?.(`${tag} could not write ${path}: ${String(err)}`);
    return false;
  }
}
