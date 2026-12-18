/**
 * Community_Lighting_MZ redraws two screen-sized canvases (darkness multiply + additive light) on the CPU every
 * frame and uploads both: 36 ms per frame on a dark map of FALLENMAGE. Lights are soft gradients, so the two mask
 * canvases are made half size here: their context draws at 0.5 scale (the plugin's own setTransform /
 * resetTransform keep that scale) and the mask sprites are shown at 2x. A quarter of the pixels to fill and to
 * upload; the result is the same light, slightly softer at hard edges. The plugin's Lightmask class is private, so
 * it is found through its instance on the map.
 */
type LogFn = (msg: string) => void;

const S = 0.5;

function halfBitmap(runtime: Record<string, any>, width: number, height: number): any {
  const bmp = new runtime.Bitmap(Math.ceil(width * S), Math.ceil(height * S));
  const ctx = bmp.context;
  const setT = ctx.setTransform;
  ctx.setTransform = function (a: any, b?: number, c?: number, d?: number, e?: number, f?: number) {
    if (typeof a !== 'number') {
      const m = a || {};
      return setT.call(ctx, (m.a ?? 1) * S, (m.b ?? 0) * S, (m.c ?? 0) * S, (m.d ?? 1) * S, (m.e ?? 0) * S, (m.f ?? 0) * S);
    }
    return setT.call(ctx, a * S, b! * S, c! * S, d! * S, e! * S, f! * S);
  };
  ctx.resetTransform = function () { return setT.call(ctx, S, 0, 0, S, 0, 0); };
  ctx.resetTransform();
  const full = { w: width, h: height };
  bmp.clear = function () { this.clearRect(0, 0, full.w, full.h); };
  bmp.fillAll = function (color: string) { this.fillRect(0, 0, full.w, full.h, color); };
  bmp.__drHalfMask = true;
  return bmp;
}

export function installHalfLightMask(runtime: Record<string, any>, log: LogFn): boolean {
  const SS = runtime.Spriteset_Map?.prototype;
  if (!SS || SS.__drHalfLightMask || typeof runtime.Bitmap !== 'function') return false;
  SS.__drHalfLightMask = true;
  let done = false;
  const convert = (lm: any) => {
    const mb = lm?._maskBitmaps;
    if (!mb || mb.multiply?.__drHalfMask || !mb.multiply || !mb.additive) return;
    const w = mb.multiply.width;
    const h = mb.multiply.height;
    const old = [mb.multiply, mb.additive];
    mb.multiply = halfBitmap(runtime, w, h);
    mb.additive = halfBitmap(runtime, w, h);
    for (const b of old) { try { b.destroy(); } catch { /* ignore */ } }
  };
  const patchClass = (lm: any) => {
    const proto = Object.getPrototypeOf(lm);
    if (!proto || proto.__drHalf || typeof proto._addSprite !== 'function' || typeof proto._createBitmaps !== 'function') {
      return false;
    }
    proto.__drHalf = true;
    const create = proto._createBitmaps;
    proto._createBitmaps = function (this: any) {
      const r = create.apply(this, arguments);
      convert(this);
      return r;
    };
    const add = proto._addSprite;
    proto._addSprite = function (this: any, x: number, y: number, bitmap: any) {
      const r = add.apply(this, arguments);
      const sprite = this._sprites?.[this._sprites.length - 1];
      if (bitmap?.__drHalfMask && sprite?.scale) sprite.scale.set(1 / S, 1 / S);
      return r;
    };
    return true;
  };
  const check = (spriteset: any) => {
    if (!spriteset || spriteset.__drLmChecked) return;
    const find = (o: any, depth: number): any => {
      if (!o || depth > 3) return null;
      for (const c of o.children || []) {
        if (c?.constructor?.name === 'Lightmask' && c._maskBitmaps) return c;
        const f = find(c, depth + 1);
        if (f) return f;
      }
      return null;
    };
    const lm = find(spriteset, 0);
    if (!lm) return;
    spriteset.__drLmChecked = true;
    if (!done && patchClass(lm)) {
      done = true;
      log('[mz-compat] Community Lighting: light masks drawn at half size (a quarter of the pixels each frame)');
    }
    if (done) convert(lm);
  };
  // The plugin adds its Lightmask in createLowerLayer; checked right after it and again when the map starts
  // (a plugin may build the spriteset its own way).
  if (typeof SS.createLowerLayer === 'function') {
    const lower = SS.createLowerLayer;
    SS.createLowerLayer = function (this: any) {
      const r = lower.apply(this, arguments);
      try { check(this); } catch { /* ignore */ }
      return r;
    };
  }
  const SM = runtime.Scene_Map?.prototype;
  // Last resort, if a plugin replaces both of the above: once a second on the map until it is found.
  if (SM && typeof SM.update === 'function') {
    const update = SM.update;
    let tick = 0;
    SM.update = function (this: any) {
      if ((++tick % 60) === 0 && this._spriteset && !this._spriteset.__drLmChecked) {
        try { check(this._spriteset); } catch { /* ignore */ }
      }
      return update.apply(this, arguments);
    };
  }
  if (SM && typeof SM.start === 'function') {
    const start = SM.start;
    SM.start = function (this: any) {
      const r = start.apply(this, arguments);
      try { check(this._spriteset); } catch { /* ignore */ }
      return r;
    };
  }
  return true;
}
