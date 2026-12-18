/**
 * "Show Picture" with a new file on a picture number that is already shown (a scene going ASleep1 -> ASleep2 ...):
 * MV / MZ give the sprite the new bitmap at once and draw nothing until it is decoded. On the PC that is less than a
 * frame; on the Switch it is a few, so the map under the picture flashed each time (Mina Lewd Ops). The sprite now
 * keeps its loaded old picture until the new one is ready, then switches. Pictures that are erased or whose new
 * file fails switch right away, as before.
 */
type LogFn = (msg: string) => void;

export function installPictureSwapKeep(runtime: Record<string, any>, log?: LogFn): boolean {
  const SP = runtime.Sprite_Picture?.prototype;
  if (!SP || SP.__drSwapKeep || typeof SP.loadBitmap !== 'function') return false;
  SP.__drSwapKeep = true;
  let logged = false;
  const orig = SP.loadBitmap;
  SP.loadBitmap = function (this: any) {
    const old = this.bitmap;
    this.__drSwapPending = null;
    const r = orig.apply(this, arguments);
    const next = this.bitmap;
    const oldReady = old && old !== next && typeof old.isReady === 'function' && old.isReady() && old.width > 0;
    const nextLoading = next && typeof next.isReady === 'function' && !next.isReady() &&
      !(typeof next.isError === 'function' && next.isError());
    if (oldReady && nextLoading && this._pictureName) {
      this.__drSwapPending = next;
      this.__drSwapOld = old;
      this.bitmap = old;
      if (!logged && log) {
        logged = true;
        log('[compat] a changed picture keeps showing the old one until the new file is loaded (no map flashing through)');
      }
    }
    return r;
  };
  const update = SP.update;
  SP.update = function (this: any) {
    const next = this.__drSwapPending;
    if (next) {
      if (this.bitmap !== this.__drSwapOld) {
        this.__drSwapPending = this.__drSwapOld = null; // erased or changed meanwhile
      } else if (next.isReady() || (typeof next.isError === 'function' && next.isError())) {
        this.__drSwapPending = this.__drSwapOld = null;
        this.bitmap = next;
      }
    }
    return update.apply(this, arguments);
  };
  return true;
}
