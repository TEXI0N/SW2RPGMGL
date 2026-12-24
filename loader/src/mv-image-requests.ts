/**
 * MV: pictures an event might show are not loaded ahead of time, and a missing picture does not stop the game.
 *
 * 1. When an event starts, MV 1.6 "requests" every picture, face and animation in its commands and in all the
 *    common events it calls (sleeping twins: up to 376 pictures of 1344x946), and throws each one away as soon as
 *    it has loaded ('purged'): in a browser that only fills the disk cache. Here every one was read and unpacked
 *    for nothing (5 MB each, given back only by the next garbage collection), until the memory ran out and the
 *    game closed. The picture is loaded when it is shown, as it was before too.
 * 2. A picture that is not in the game folder is shown as an empty one, instead of "Loading Error" and the end.
 */
import { normalizedSource } from './stock-source';

type LogFn = (msg: string) => void;

const LET_GO = /else\{this\._loadingState='purged';this\._clearImgInstance\(\);?\}/;
const START_REQUEST = /^function\(\)\{if\(this\._loadingState==='pending'\)\{this\._decodeAfterRequest=false;this\._requestImage\(this\._url\);?\}\};?$/;
const REQUEST = /^function\(path,hue\)\{key=this\._generateCacheKey\(path,hue\);bitmap=this\._imageCache\.get\(key\);if\(!bitmap\)\{bitmap=Bitmap\.request\(path\);bitmap\.addLoadListener\(function\(\)\{bitmap\.rotateHue\(hue\);\}\);this\._imageCache\.add\(key,bitmap\);this\._requestQueue\.enqueue\(key,bitmap\);\}else\{this\._requestQueue\.raisePriority\(key\);\}returnbitmap;\};?$/;

/** Not kept in the image cache, so this only bounds how many small objects are reused between events. */
const MAX_KNOWN = 3000;

/** Install before anything of ours wraps Bitmap._onLoad (mv-preload-pace.ts). */
export function installMvRequestSkip(runtime: Record<string, any>, log?: LogFn): boolean {
  const B = runtime.Bitmap;
  const BP = B?.prototype;
  const IM = runtime.ImageManager;
  if (!BP || BP.__drRequestSkip || typeof BP.startRequest !== 'function') return false;
  // Only where a finished request is thrown away again (a plugin may keep it instead).
  if (!LET_GO.test(normalizedSource(BP._onLoad)) || !START_REQUEST.test(normalizedSource(BP.startRequest))) return false;
  BP.__drRequestSkip = true;
  BP.startRequest = function (this: any) {
    if (this._loadingState === 'pending') {
      this._decodeAfterRequest = false;
      this._loadingState = 'purged'; // decode() loads it when it is really needed
    }
  };
  if (IM && REQUEST.test(normalizedSource(IM.requestNormalBitmap)) && typeof B.request === 'function') {
    const known = new Map<string, any>();
    IM.requestNormalBitmap = function (this: any, path: string, hue: number) {
      const key = this._generateCacheKey(path, hue);
      const cached = this._imageCache.get(key);
      if (cached) return cached;
      let bitmap = known.get(key);
      if (!bitmap || bitmap._loadingState !== 'purged') {
        bitmap = B.request(path);
        bitmap.addLoadListener(() => { bitmap.rotateHue(hue); });
        bitmap._decodeAfterRequest = false;
        bitmap._loadingState = 'purged';
        if (known.size >= MAX_KNOWN) known.clear();
        known.set(key, bitmap);
      }
      return bitmap;
    };
  }
  log?.('[compat] pictures an event might show are loaded when shown, not all when it starts');
  return true;
}

export function installMvMissingImages(
  runtime: Record<string, any>,
  exists: (relPath: string) => boolean,
  log?: LogFn,
): boolean {
  const BP = runtime.Bitmap?.prototype;
  const RH = runtime.ResourceHandler;
  if (!BP || BP.__drMissingImages || typeof BP._requestImage !== 'function' || typeof RH?.createLoader !== 'function') return false;
  BP.__drMissingImages = true;
  // createLoader() gets no bitmap: remember which one is asking
  let asking: any = null;
  for (const name of ['_requestImage', 'decode']) {
    const orig = BP[name];
    if (typeof orig !== 'function') continue;
    BP[name] = function (this: any) {
      const before = asking;
      asking = this;
      try {
        return orig.apply(this, arguments as any);
      } finally {
        asking = before;
      }
    };
  }
  const isMissing = (url: string): boolean => {
    if (!/^img\//i.test(url)) return false;
    const plain = url.split('?')[0];
    const base = plain.replace(/\.[^./]+$/, '');
    return !exists(plain) && !exists(`${base}.rpgmvp`) && !exists(`${base}.png_`);
  };
  let logged = 0;
  const origCreate = RH.createLoader;
  RH.createLoader = function (this: any, url: string) {
    const bitmap = asking;
    const onError = origCreate.apply(this, arguments as any);
    if (!bitmap || typeof onError !== 'function') return onError;
    return function (this: any) {
      let missing = false;
      try { missing = isMissing(String(url ?? '')); } catch { /* the game's own handling */ }
      if (!missing || bitmap.isReady?.()) return onError.apply(this, arguments as any);
      if (logged < 20) {
        logged++;
        log?.(`[compat] ${url} is not in the game folder: shown as an empty picture`);
      }
      bitmap._image = null;
      bitmap._createCanvas(1, 1);
      bitmap._loadingState = 'loaded';
      bitmap._setDirty?.();
      bitmap._callLoadListeners();
    };
  };
  return true;
}
