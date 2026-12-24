/**
 * Events often show a picture and fade in on the next frame ("Show Picture", "Fadein Screen"). On the PC the picture
 * is decoded before the fade gets bright; on the Switch decoding takes a few frames, so the map under the picture
 * showed through for a frame or two (Mina Lewd Ops' bed scene). A fade-in that has not started yet now waits
 * at black until the shown pictures are loaded, for at most MAX_WAIT frames.
 */
type LogFn = (msg: string) => void;

const MAX_WAIT = 30;

/** @param exists is this file in the game folder? */
export function installFadeInWait(runtime: Record<string, any>, exists: (relPath: string) => boolean, log?: LogFn): boolean {
  const GS = runtime.Game_Screen?.prototype;
  const IM = runtime.ImageManager;
  if (!GS || !IM || GS.__drFadeWait || typeof GS.updateFadeIn !== 'function' || typeof IM.loadPicture !== 'function') {
    return false;
  }
  GS.__drFadeWait = true;
  let logged = false;
  // Not a property of the screen: Game_Screen goes into save files.
  const waits = new WeakMap<object, number>();
  // Plugins keep pictures elsewhere (TRP_SkitMZ: img/pictures/busts/<name>/): loading "spring" from img/pictures
  // failed and stopped the game. Only what is there is asked for.
  const known = new Map<string, boolean>();
  const isFile = (name: string): boolean => {
    let there = known.get(name);
    if (there === undefined) {
      const base = `img/pictures/${name}`;
      there = exists(`${base}.png`) || exists(`${base}.png_`) || exists(`${base}.rpgmvp`);
      known.set(name, there);
    }
    return there;
  };
  const picturesLoading = (screen: any): boolean => {
    for (const pic of screen._pictures || []) {
      const name = pic?._name;
      // Only names that are picture files: text pictures get made-up names ("__dtext:...", from our DTextPicture
      // memo) that the picture sprite draws itself; loading those as files failed with a fatal 404.
      if (!name || typeof name !== 'string' || name.startsWith('__') || /[:|<>*?"]/.test(name) || !isFile(name)) continue;
      const bmp = IM.loadPicture(name);
      if (bmp && !bmp.isReady() && !(typeof bmp.isError === 'function' && bmp.isError())) return true;
    }
    return false;
  };
  const orig = GS.updateFadeIn;
  GS.updateFadeIn = function (this: any) {
    // Only before the first step of a fade-in from black.
    if (this._fadeInDuration > 0 && this._brightness <= 0) {
      const waited = waits.get(this) || 0;
      if (waited < MAX_WAIT && picturesLoading(this)) {
        waits.set(this, waited + 1);
        if (!logged && log) {
          logged = true;
          log('[compat] fade-in waits for its pictures to load (no map showing through)');
        }
        return;
      }
    }
    waits.delete(this);
    return orig.apply(this, arguments);
  };
  return true;
}
