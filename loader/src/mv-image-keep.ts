/**
 * MV: window skins, character sheets, faces and tilesets stay cached when a game calls ImageManager.clear() (MV).
 *
 * Some games clear MV's image cache from their events (one does it at every door). Everything is loaded again
 * when asked for next, and on a PC that is instant: MV takes an already decoded image at once (Bitmap._requestImage
 * checks image.width right after setting src). Here every load finishes a frame later at the earliest, so a menu
 * opened right after read its text colours from a window skin that was not there yet (black text), and the player's
 * sprite sheet was missing for a second (player invisible). MZ keeps its system images in a cache of their own; here
 * the ready images of these small folders are put back into the new cache. The big pictures are not kept.
 */

type LogFn = (msg: string) => void;

const KEEP = /^img\/(system|characters|faces|tilesets)\//;

export function installMvImageKeep(runtime: Record<string, any>, log?: LogFn): boolean {
  const IM = runtime.ImageManager;
  if (!IM || IM.__drImageKeep || typeof IM.clear !== 'function' || typeof IM.loadNormalBitmap !== 'function') return false;
  IM.__drImageKeep = true;
  let logged = false;
  const orig = IM.clear;
  IM.clear = function (this: any) {
    const keep: any[] = [];
    try {
      const items = this._imageCache?._items || {};
      for (const key of Object.keys(items)) {
        const it = items[key];
        const b = it?.bitmap;
        if (!KEEP.test(key) || !b || typeof b.isReady !== 'function') continue;
        if (b.isReady() && !(typeof b.isError === 'function' && b.isError())) keep.push(it);
      }
    } catch { /* never block the game's own clear */ }
    const r = orig.apply(this, arguments as any);
    try {
      const cache = this._imageCache;
      if (cache?._items && keep.length) {
        for (const it of keep) {
          if (cache._items[it.key]) continue;
          cache._items[it.key] = { bitmap: it.bitmap, touch: Date.now(), key: it.key };
          if (it.reservationId) cache._items[it.key].reservationId = it.reservationId;
        }
        if (!logged) {
          logged = true;
          log?.(`[compat] ImageManager.clear(): window skins, characters, faces and tilesets stay loaded (${keep.length} kept)`);
        }
      }
    } catch { /* ignore */ }
    return r;
  };
  return true;
}
