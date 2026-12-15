import { log } from './log';

/**
 * GradientWipe.js fades pictures and characters with a WebGL filter: each pixel appears when the brightness of a
 * gradient image passes the current time. PIXI's CanvasRenderer ignores filters, so a wiped picture stayed fully
 * visible (Noel The Mortal Fate: the character introductions were one plain colour). Same formula here with a
 * small mask that is scaled over the sprite; gradients are smooth, so a low resolution is enough.
 */
const MASK_W = 192;
const MASK_H = 108;

export function installCanvasGradientWipe(runtime: any): boolean {
  const Filter = runtime.PIXI?.filters?.GradientWipeFilter;
  const proto = runtime.Sprite?.prototype;
  const doc = runtime.document;
  if (
    typeof Filter !== 'function' || typeof proto?._renderCanvas !== 'function' || proto.__drGradientWipe ||
    typeof doc?.createElement !== 'function'
  ) return false;
  proto.__drGradientWipe = true;
  const canvas = (w: number, h: number): any => {
    const c = doc.createElement('canvas');
    c.width = w;
    c.height = h;
    return c;
  };
  const brightness = new WeakMap<object, Uint8Array>();
  const levels = (bitmap: any): Uint8Array | null => {
    if (!bitmap || (typeof bitmap.isReady === 'function' && !bitmap.isReady())) return null;
    let out = brightness.get(bitmap);
    if (out) return out;
    const src = bitmap._image || bitmap._canvas;
    if (!src || !(bitmap.width > 0) || !(bitmap.height > 0)) return null;
    const ctx = canvas(MASK_W, MASK_H).getContext('2d');
    ctx.drawImage(src, 0, 0, bitmap.width, bitmap.height, 0, 0, MASK_W, MASK_H);
    const px = ctx.getImageData(0, 0, MASK_W, MASK_H).data;
    out = new Uint8Array(MASK_W * MASK_H);
    for (let i = 0, p = 0; i < out.length; i++, p += 4) {
      out[i] = Math.round((0.299 * px[p] + 0.587 * px[p + 1] + 0.114 * px[p + 2]) * (px[p + 3] / 255));
    }
    brightness.set(bitmap, out);
    return out;
  };

  // Per filter: mask and masked image
  const states = new WeakMap<object, any>();
  let loggedNativeMask = false;
  const maskedTexture = (sprite: any, filter: any): any => {
    const texture = sprite._texture;
    const frame = texture?._frame;
    const source = texture?.baseTexture?.source;
    const level = levels(filter._gradientSprite?.bitmap);
    if (!source || !frame || frame.width < 1 || frame.height < 1 || !level) return null;
    let st = states.get(filter);
    if (!st || st.w !== frame.width || st.h !== frame.height) {
      const mask = canvas(MASK_W, MASK_H);
      const maskCtx = mask.getContext('2d');
      const out = canvas(Math.ceil(frame.width), Math.ceil(frame.height));
      st = {
        w: frame.width, h: frame.height, mask, maskCtx, data: maskCtx.createImageData(MASK_W, MASK_H), key: '',
        out, outCtx: out.getContext('2d'), texture: new runtime.PIXI.Texture(new runtime.PIXI.BaseTexture(out)),
      };
      states.set(filter, st);
    }
    const soft = Number(filter.softness) || 0;
    const time = Number(filter.time) || 0;
    const reverse = Boolean(filter.reverse);
    const key = `${time}|${soft}|${reverse}`;
    if (st.key !== key) {
      st.key = key;
      const d = st.data.data;
      const nativeMask = (globalThis as any).__drNative?.applyGradientWipeMask;
      let usedNative = false;
      if (typeof nativeMask === 'function') {
        try {
          if (nativeMask(level, d, time, soft, reverse) === true) {
            usedNative = true;
            if (!loggedNativeMask) {
              loggedNativeMask = true;
              log('[compat] GradientWipe: native mask fill active');
            }
          }
        } catch { /* fall back to JS */ }
      }
      if (!usedNative) {
        const alpha = new Uint8Array(256);
        for (let b = 0; b < 256; b++) {
          let a = time - (reverse ? 255 - b : b);
          if (soft > 1) a /= soft;
          alpha[b] = a >= 1 ? 255 : a > 0 ? Math.round(a * 255) : 0;
        }
        for (let i = 0, p = 3; i < level.length; i++, p += 4) d[p] = alpha[level[i]];
      }
      st.maskCtx.putImageData(st.data, 0, 0);
    }
    const ctx = st.outCtx;
    ctx.globalCompositeOperation = 'source-over';
    ctx.clearRect(0, 0, st.out.width, st.out.height);
    ctx.drawImage(source, frame.x, frame.y, frame.width, frame.height, 0, 0, frame.width, frame.height);
    ctx.globalCompositeOperation = 'destination-in';
    ctx.drawImage(st.mask, 0, 0, MASK_W, MASK_H, 0, 0, frame.width, frame.height);
    ctx.globalCompositeOperation = 'source-over';
    return st.texture;
  };

  const origRender = proto._renderCanvas;
  proto._renderCanvas = function (renderer: any) {
    const filter = this._GWFilter;
    if (!(filter instanceof Filter)) return origRender.call(this, renderer);
    if (filter.time <= 0 && Number(filter.softness) >= 0) return undefined; // nothing visible yet / any more
    const texture = maskedTexture(this, filter);
    if (!texture) return origRender.call(this, renderer);
    const own = this._texture;
    this._texture = texture;
    try {
      return origRender.call(this, renderer);
    } finally {
      this._texture = own;
    }
  };
  log('[compat] GradientWipe: canvas version of the wipe filter');
  return true;
}
