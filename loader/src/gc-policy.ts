/**
 * MV: when to run the memory cleanup that V8 does not start by itself (canvases and pictures are memory it does not
 * see). It stops the game: 0.1 s in most games, 0.3-0.7 s in one that holds a lot of data.
 */
export interface GcState {
  now: number;
  lastGcAt: number;
  lastGcMs: number;
  /** growth of the memory V8 reports for canvases since the last cleanup, MiB (negative: unknown) */
  grownMiB: number;
  /** pictures unpacked since the last cleanup, MiB */
  imageMiB: number;
  /** a finished video still holds its decoder */
  video?: boolean;
}

const SLOW_MS = 200;
const GROWTH_MIB = 48;
const IMAGE_MIB = 512;
/** Unpacked pictures at which it can't wait any longer. Each is held twice, so about 4 GB. */
const IMAGE_MAX_MIB = 2048;

/** The screen is black between two scenes: the best moment. */
export function gcBetweenScenes(s: GcState): boolean {
  const since = s.now - s.lastGcAt;
  if (since >= 45000 || s.imageMiB >= IMAGE_MIB) return true;
  // where it is slow, use every black moment so that it is never needed in view
  return s.lastGcMs >= SLOW_MS && s.grownMiB >= GROWTH_MIB && since >= 10000;
}

/** During play. `quiet`: the player stands still or reads. */
export function gcDuringPlay(s: GcState, quiet: boolean): boolean {
  if (s.imageMiB >= IMAGE_MAX_MIB) return true;
  if (!quiet || s.now - s.lastGcAt < 20000) return false;
  return Boolean(s.video) || s.grownMiB >= (s.lastGcMs >= SLOW_MS ? 3 * GROWTH_MIB : GROWTH_MIB) || s.imageMiB >= 2 * IMAGE_MIB;
}
