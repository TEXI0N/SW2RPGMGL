/**
 * Sharp window text for RPG Maker MV / MZ.
 *
 * Window contents (the bitmaps the game draws its text into) are normally the size of the window in game
 * pixels, and the game picture is then scaled up to the screen (e.g. 816x624 -> 1412x1080), which blurs the
 * text. Here those bitmaps get a 2x canvas with a 2x drawing transform and a PIXI base texture of resolution 2:
 * the game still sees the same sizes and coordinates, but text, icons and shapes are drawn with twice the
 * detail and the screen shows them sharper. Only window contents change, plus the text pictures of the
 * DTextPicture plugin (`D_TEXT`, drawn like window text); other bitmaps stay as they are.
 *
 * Set per game in the launcher ("sharpText": false in sw2rpgmgl.json turns it off).
 */

type LogFn = (msg: string) => void;

/** Logical pixels above which a window's contents stay at 1x (memory: 4 bytes x 4 per logical pixel). */
const MAX_LOGICAL_PIXELS = 2_000_000;

/** The scale used for window contents: 2 when the game is shown noticeably larger than its own size. */
export function hiResTextScale(gameHeight: number, screenHeight: number): number {
  if (!(gameHeight > 0) || !(screenHeight > 0)) return 1;
  return screenHeight / gameHeight >= 1.2 ? 2 : 1;
}

function setBaseTextureResolution(bt: any, realW: number, realH: number, s: number): void {
  if (!bt) return;
  if (typeof bt.setRealSize === 'function') {
    // PIXI v5 (MZ)
    bt.setRealSize(realW, realH, s);
  } else {
    // PIXI v4 (MV): update() reads the canvas size and divides it by the resolution
    bt.resolution = s;
    if (typeof bt.update === 'function') bt.update();
    else {
      bt.realWidth = realW;
      bt.realHeight = realH;
      bt.width = realW / s;
      bt.height = realH / s;
    }
  }
  if (typeof bt.update === 'function') bt.update();
}

/** Gives `bitmap` a canvas `s` times larger in each direction, keeping its logical size. */
export function makeBitmapHiRes(bitmap: any, s: number): boolean {
  if (!bitmap || s <= 1 || bitmap.__drHiRes) return false;
  if (bitmap._image || bitmap._url) return false; // loaded images keep their pixels
  const canvas = bitmap._canvas;
  const ctx = bitmap._context;
  if (!canvas || !ctx || typeof ctx.setTransform !== 'function') return false;
  const lw = Math.max(1, canvas.width | 0);
  const lh = Math.max(1, canvas.height | 0);
  if (lw * lh > MAX_LOGICAL_PIXELS) return false;

  bitmap.__drHiRes = s;
  bitmap.__drLw = lw;
  bitmap.__drLh = lh;
  const origSetTransform = ctx.setTransform.bind(ctx);
  if (!ctx.__drHiResTransform) {
    ctx.__drHiResTransform = true;
    ctx.setTransform = function (a: any, b?: number, c?: number, d?: number, e?: number, f?: number) {
      if (a && typeof a === 'object') {
        return origSetTransform(
          (a.a ?? 1) * s, (a.b ?? 0) * s, (a.c ?? 0) * s,
          (a.d ?? 1) * s, (a.e ?? 0) * s, (a.f ?? 0) * s,
        );
      }
      return origSetTransform(
        (Number(a) || 0) * s, (Number(b) || 0) * s, (Number(c) || 0) * s,
        (Number(d) || 0) * s, (Number(e) || 0) * s, (Number(f) || 0) * s,
      );
    };
    if (typeof ctx.resetTransform === 'function') {
      ctx.resetTransform = function () {
        return origSetTransform(s, 0, 0, s, 0, 0);
      };
    }
  }
  const apply = (w: number, h: number) => {
    canvas.width = w * s;
    canvas.height = h * s;
    origSetTransform(s, 0, 0, s, 0, 0);
    setBaseTextureResolution(bitmap._baseTexture ?? bitmap.__baseTexture, w * s, h * s, s);
  };
  apply(lw, lh);

  Object.defineProperty(bitmap, 'width', {
    configurable: true,
    get() {
      if (typeof this.isReady === 'function' && !this.isReady()) return 0;
      return this.__drLw;
    },
  });
  Object.defineProperty(bitmap, 'height', {
    configurable: true,
    get() {
      if (typeof this.isReady === 'function' && !this.isReady()) return 0;
      return this.__drLh;
    },
  });
  bitmap.resize = function (width: number, height: number) {
    const w = Math.max(width || 0, 1);
    const h = Math.max(height || 0, 1);
    this.__drLw = w;
    this.__drLh = h;
    apply(w, h);
  };
  // Custom Bitmap.clear() (e.g. `_createCanvas(this.width, this.height)`) would shrink a hi-res canvas
  // back to 1x and wipe its 2x transform; clear the full backing canvas in place instead.
  bitmap.clear = function () {
    ctx.save();
    origSetTransform(1, 0, 0, 1, 0, 0);
    ctx.clearRect(0, 0, canvas.width, canvas.height);
    ctx.restore();
    if (typeof this._setDirty === 'function') this._setDirty();
    else (this._baseTexture ?? this.__baseTexture)?.update?.();
  };
  // pixel reads use canvas pixels
  bitmap.getPixel = function (x: number, y: number) {
    const data = ctx.getImageData(Math.floor(x * s), Math.floor(y * s), 1, 1).data;
    let result = '#';
    for (let i = 0; i < 3; i++) result += data[i].toString(16).padStart(2, '0');
    return result;
  };
  bitmap.getAlphaPixel = function (x: number, y: number) {
    return ctx.getImageData(Math.floor(x * s), Math.floor(y * s), 1, 1).data[3];
  };
  return true;
}

/**
 * Hooks Window_Base#createContents so new window contents are sharp, and Bitmap#blt / #bltImage so copying
 * *from* a sharp bitmap reads the right canvas pixels. Returns false when the game has no Window_Base.
 */
export function installHiResText(runtime: Record<string, any>, log?: LogFn): boolean {
  const WB = runtime.Window_Base?.prototype;
  const BitmapProto = runtime.Bitmap?.prototype;
  if (!WB || !BitmapProto || typeof WB.createContents !== 'function' || WB.__drHiResText) return false;
  WB.__drHiResText = true;

  const scaleNow = () => {
    const gh = Number(runtime.Graphics?.height) || 0;
    const sh = Number(runtime.screen?.height ?? (globalThis as any).screen?.height) || 0;
    return hiResTextScale(gh, sh);
  };

  let logged = false;
  const origCreate = WB.createContents;
  WB.createContents = function (this: any, ...args: any[]) {
    const res = origCreate.apply(this, args);
    const s = scaleNow();
    if (s > 1 && makeBitmapHiRes(this.contents, s)) {
      // re-apply the font after the canvas resize reset the context
      if (typeof this.resetFontSettings === 'function') this.resetFontSettings();
      if (!logged) {
        logged = true;
        log?.(`[compat] sharp window text: ${s}x`);
      }
    }
    return res;
  };

  const wrapBlt = (name: string) => {
    const orig = BitmapProto[name];
    if (typeof orig !== 'function') return;
    BitmapProto[name] = function (this: any, source: any, sx: number, sy: number, sw: number, sh: number,
      dx: number, dy: number, dw?: number, dh?: number) {
      const s = source?.__drHiRes;
      if (!s) return orig.call(this, source, sx, sy, sw, sh, dx, dy, dw, dh);
      // copy from a sharp bitmap: its canvas is s times larger
      dw = dw || sw;
      dh = dh || sh;
      if (!(sw > 0 && sh > 0 && dw > 0 && dh > 0)) return;
      const ctx = this._context ?? this.context;
      const img = source._canvas ?? source.canvas;
      if (!ctx || !img) return;
      ctx.globalCompositeOperation = 'source-over';
      ctx.drawImage(img, sx * s, sy * s, sw * s, sh * s, dx, dy, dw, dh);
      if (typeof this._setDirty === 'function') this._setDirty();
      else this._baseTexture?.update?.();
    };
  };
  if (!BitmapProto.__drHiResBlt) {
    BitmapProto.__drHiResBlt = true;
    wrapBlt('blt');
  }

  // DTextPicture: makeDynamicBitmap() creates the picture's bitmap, calls applyTextDecoration() on it and only
  // then draws the text, so that is where the new bitmap gets its 2x canvas.
  const SP = runtime.Sprite_Picture?.prototype;
  if (SP && typeof SP.makeDynamicBitmap === 'function' && typeof SP.applyTextDecoration === 'function'
    && !SP.__drHiResDText) {
    SP.__drHiResDText = true;
    let dLogged = false;
    const origDeco = SP.applyTextDecoration;
    SP.applyTextDecoration = function (this: any, ...args: any[]) {
      const s = scaleNow();
      if (s > 1 && makeBitmapHiRes(this.bitmap, s) && !dLogged) {
        dLogged = true;
        log?.(`[compat] sharp picture text (DTextPicture): ${s}x`);
      }
      return origDeco.apply(this, args);
    };
  }
  return true;
}
