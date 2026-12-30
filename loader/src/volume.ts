/**
 * Volume of all sound of a game (Quick Menu), on top of the game's own volume settings. The runtime applies it to its
 * audio output (__drNative.setMasterVolume), so music, sounds and movies change together.
 * "volume" in sw2rpgmgl.json: 0 to 100; 100 is the default and is not written.
 */
import { updateGameSettings } from './game-settings';

export const volume = { percent: 100, beforeMute: 100, changed: false };

function apply(): void {
  // squared: loudness is heard that way, so 50 sounds about half as loud
  (globalThis as any).__drNative?.setMasterVolume?.((volume.percent / 100) ** 2);
}

export function volumeAvailable(): boolean {
  return typeof (globalThis as any).__drNative?.setMasterVolume === 'function';
}

export function configureVolume(percent: number | undefined, log?: (m: string) => void): void {
  volume.percent = volume.beforeMute = percent ?? 100;
  volume.changed = false;
  if (volume.percent === 100) return;
  apply();
  log?.(`[audio] volume: ${volume.percent}%`);
}

/** One step of 10 up (1) or down (-1). */
export function changeVolume(dir: number): void {
  const step = dir > 0 ? Math.floor(volume.percent / 10) + 1 : Math.ceil(volume.percent / 10) - 1;
  volume.percent = Math.min(100, Math.max(0, step * 10));
  volume.changed = true;
  apply();
}

export function toggleMute(): void {
  if (volume.percent > 0) {
    volume.beforeMute = volume.percent;
    volume.percent = 0;
  } else {
    volume.percent = volume.beforeMute || 100;
  }
  volume.changed = true;
  apply();
}

/** Called when the row is left or the menu closes, so the SD card is not written on every step. */
export function saveVolume(gameDir: string, log?: (m: string) => void): void {
  if (!volume.changed) return;
  volume.changed = false;
  updateGameSettings(gameDir, '[audio]', (obj) => {
    if (volume.percent === 100) delete obj.volume;
    else obj.volume = volume.percent;
  }, log);
  log?.(`[audio] volume -> ${volume.percent}%`);
}
